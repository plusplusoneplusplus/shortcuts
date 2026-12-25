//! Runs the tests of AI reviewers (`coc_native_core::review_testing`): each
//! review is one question to a provider's tool, in a folder of its own that
//! holds the old code. What is done is stored at once, so a test that stops, or
//! a server that restarts, loses only the reviews that ran.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::time::{Duration, Instant};

use coc_native_core::dreams::now_millis;
use coc_native_core::forge_git::repo::RepoGit;
use coc_native_core::review_testing::rules::{self, RuleTest};
use coc_native_core::review_testing::test::{self, Outcome, Review, Reviewer, Test};
use coc_native_core::review_testing::{folder, review};
use coc_native_core::sqlite::Database;
use futures_util::future::join_all;
use serde_json::json;
use tokio_util::sync::CancellationToken;

use crate::agent_catalog::Launch;
use crate::one_shot::{OneShots, Question};
use crate::rpc::{self, Upstream};

/// Reviews of one reviewer at a time.
const AT_ONCE: usize = 2;
const REVIEW_LIMIT: Duration = Duration::from_secs(20 * 60);
const CHECK_LIMIT: Duration = Duration::from_secs(5 * 60);
/// A reviewer that fails this often in a row, signed out or over its plan, gets
/// no more reviews.
const GIVE_UP: usize = 3;

#[derive(Clone)]
pub(crate) struct ReviewTests {
    node: Upstream,
    models: OneShots,
    running: Arc<Mutex<HashMap<String, Running>>>,
}

#[derive(Clone, Default)]
struct Running {
    /// A rule test, not one of the reviewers.
    of_rules: bool,
    stop: CancellationToken,
    ended: CancellationToken,
}

/// Where a test's repo and its records are.
#[derive(Clone)]
pub(crate) struct Place {
    pub database: Database,
    pub data_dir: PathBuf,
    pub origin: String,
    pub root: String,
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

impl ReviewTests {
    pub fn new(node: &Upstream) -> Self {
        Self { node: node.clone(), models: OneShots::default(), running: Arc::default() }
    }

    /// Whether the repo's test runs, or its rule test.
    pub fn is_running(&self, origin: &str, of_rules: bool) -> bool {
        lock(&self.running).get(origin).is_some_and(|running| running.of_rules == of_rules)
    }

    /// Ends the running reviews of the repo; the records are written by then.
    pub async fn stop(&self, origin: &str) {
        let running = lock(&self.running).get(origin).cloned();
        if let Some(running) = running {
            running.stop.cancel();
            running.ended.cancelled().await;
        }
    }

    /// Whether the provider's tool can be started.
    pub async fn launch(&self, provider: &str) -> Result<Launch, String> {
        let asked = json!({ "provider": provider });
        let launch = rpc::query_as::<Launch>(&self.node, "agent-launch", &asked).await;
        let launch = launch.map_err(|error| error.to_string())?;
        launch.error.clone().map_or(Ok(launch), Err)
    }

    /// Runs what `test` lacks in the background; `false` when a test of the repo
    /// runs already. `test` is stored first.
    pub async fn start(&self, place: Place, test: Test) -> Result<bool, String> {
        self.start_all(place, test, None).await
    }

    /// The same for a rule test, whose rules are written first.
    pub async fn start_rules(&self, place: Place, rules: RuleTest) -> Result<bool, String> {
        self.start_all(place, rules.test.clone(), Some(rules)).await
    }

    async fn start_all(
        &self,
        place: Place,
        test: Test,
        rules: Option<RuleTest>,
    ) -> Result<bool, String> {
        let running = Running { of_rules: rules.is_some(), ..Running::default() };
        {
            let mut all = lock(&self.running);
            if all.contains_key(&place.origin) {
                return Ok(false);
            }
            if all.is_empty() {
                // What a server that ended in the middle left behind.
                let _ = std::fs::remove_dir_all(folders(&place));
            }
            all.insert(place.origin.clone(), running.clone());
        }
        let run = Arc::new(Run {
            tests: self.clone(),
            taken: Mutex::new(vec![false; test.reviews.len()]),
            test: Mutex::new(test),
            rules: rules.map(Mutex::new),
            place,
            stop: running.stop,
        });
        let stored = run.store().await;
        let ended = {
            let run = Arc::clone(&run);
            move || {
                lock(&run.tests.running).remove(&run.place.origin);
                running.ended.cancel();
            }
        };
        if stored.is_err() {
            ended();
            return stored.map(|()| true);
        }
        tokio::spawn(async move {
            let all = tokio::spawn(async move {
                if !run.has_rules().await {
                    return;
                }
                let reviewers = 0..lock(&run.test).reviewers.len();
                join_all(reviewers.map(|reviewer| run.reviewer(reviewer))).await;
            });
            if let Err(error) = all.await {
                eprintln!("[coc-server] a review test ended early: {error}");
            }
            ended();
        });
        Ok(true)
    }
}

pub(crate) fn folders(place: &Place) -> PathBuf {
    place.data_dir.join("review-testing")
}

struct Run {
    tests: ReviewTests,
    test: Mutex<Test>,
    /// Of a rule test; its `test` is the one above.
    rules: Option<Mutex<RuleTest>>,
    /// The reviews that someone does or did.
    taken: Mutex<Vec<bool>>,
    place: Place,
    stop: CancellationToken,
}

impl Run {
    /// Writes the rules of a rule test that lacks them; `false` when that failed
    /// or was stopped.
    async fn has_rules(&self) -> bool {
        let Some(rules) = &self.rules else { return true };
        if !lock(rules).rules.is_empty() {
            return true;
        }
        let written = tokio::select! {
            () = self.stop.cancelled() => return false,
            written = self.write_rules(rules) => written,
        };
        let is_written = written.is_ok();
        {
            let mut rules = lock(rules);
            match written {
                Ok(written) => rules.rules = written,
                Err(error) => rules.error = error,
            }
        }
        if let Err(error) = self.store().await {
            eprintln!("[coc-server] cannot store review rules: {error}");
        }
        is_written
    }

    async fn write_rules(&self, rules: &Mutex<RuleTest>) -> Result<Vec<String>, String> {
        let bugs = lock(rules).learned_from.clone();
        let reviewer = lock(&self.test).reviewers[rules::AFTER].clone();
        let made = self.folder(move |git, parent| folder::for_rules(git, &bugs, parent)).await?;
        let asked = self.ask(&reviewer, review::rules_prompt(), made.path(), REVIEW_LIMIT);
        review::read_rules(&asked.await?)
    }

    async fn reviewer(&self, reviewer: usize) {
        let failures = Mutex::new(0);
        join_all((0..AT_ONCE).map(|_| async {
            while *lock(&failures) < GIVE_UP {
                let Some((at, review)) = self.next(reviewer) else { return };
                let done = tokio::select! {
                    () = self.stop.cancelled() => return,
                    done = self.review(&review) => done,
                };
                {
                    let mut failures = lock(&failures);
                    *failures = if done.is_err() { *failures + 1 } else { 0 };
                }
                lock(&self.test).reviews[at].outcome = Some(done.unwrap_or_else(Outcome::Failed));
                if let Err(error) = self.store().await {
                    eprintln!("[coc-server] cannot store a review test: {error}");
                }
            }
        }))
        .await;
    }

    fn next(&self, reviewer: usize) -> Option<(usize, Review)> {
        let test = lock(&self.test);
        let mut taken = lock(&self.taken);
        let mut open = test.reviews.iter().enumerate();
        let (at, review) = open.find(|(at, review)| {
            review.reviewer == reviewer && review.outcome.is_none() && !taken[*at]
        })?;
        taken[at] = true;
        Some((at, review.clone()))
    }

    async fn store(&self) -> Result<(), String> {
        let (place, test) = (self.place.clone(), lock(&self.test).clone());
        let rules = self.rules.as_ref().map(|rules| lock(rules).clone());
        blocking(move || match rules {
            Some(rules) => {
                let rules = RuleTest { test, ..rules };
                rules::put(&place.database, &place.origin, &rules, now_millis())
            }
            None => test::put(&place.database, &place.origin, &test, now_millis()),
        })
        .await
    }

    async fn review(&self, review: &Review) -> Result<Outcome, String> {
        let (reviewer, judge, change, fixes) = {
            let test = lock(&self.test);
            let change = test.change(&review.commit).cloned();
            let fixes: Vec<_> = test.fixes(&review.commit).into_iter().cloned().collect();
            (test.reviewers[review.reviewer].clone(), test.judge.clone(), change, fixes)
        };
        let change = change.ok_or("the pull request is not in the test")?;
        let reviewed = change.clone();
        let rules = match &self.rules {
            Some(rules) if review.reviewer == rules::AFTER => lock(rules).rules.clone(),
            _ => Vec::new(),
        };
        let made = self
            .folder(move |git, parent| folder::for_review(git, &reviewed, &rules, parent))
            .await?;
        let prompt = review::review_prompt(made.path().join(folder::RULES).exists());
        let started = Instant::now();
        let answer = self.ask(&reviewer, prompt, made.path(), REVIEW_LIMIT).await?;
        let seconds = started.elapsed().as_secs() as u32;
        drop(made);

        let findings = review::read_findings(&answer)?;
        let mut caught = Vec::new();
        for fix in fixes {
            if findings.is_empty() {
                caught.push(None);
                continue;
            }
            let (change, listed) = (change.clone(), review::findings_file(&findings));
            let prompt = review::check_prompt(&fix);
            let made = self
                .folder(move |git, parent| folder::for_check(git, &change, &fix, &listed, parent));
            let made = made.await?;
            let answer = self.ask(&judge, prompt, made.path(), CHECK_LIMIT).await?;
            caught.push(review::read_check(&answer, findings.len())?);
        }
        Ok(Outcome::Done { findings, caught, seconds })
    }

    async fn folder(
        &self,
        make: impl FnOnce(&RepoGit, &Path) -> Result<tempfile::TempDir, String> + Send + 'static,
    ) -> Result<tempfile::TempDir, String> {
        let (root, parent) = (self.place.root.clone(), folders(&self.place));
        blocking(move || make(&RepoGit::open(root.as_str(), None), &parent)).await
    }

    async fn ask(
        &self,
        who: &Reviewer,
        prompt: String,
        folder: &Path,
        limit: Duration,
    ) -> Result<String, String> {
        let launch = self.tests.launch(&who.provider).await?;
        let given = |text: &String| Some(text.clone()).filter(|text| !text.is_empty());
        let question = Question {
            prompt,
            model: given(&who.model),
            effort: given(&who.effort),
            mode: Some("interactive"),
            limit,
            only_reads: true,
            folder: Some(folder.to_string_lossy().into_owned()),
            ..Question::default()
        };
        Ok(self.tests.models.ask(&who.provider, &launch, &question).await?.text)
    }
}

async fn blocking<T: Send + 'static>(
    work: impl FnOnce() -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    tokio::task::spawn_blocking(work).await.map_err(|error| error.to_string())?
}
