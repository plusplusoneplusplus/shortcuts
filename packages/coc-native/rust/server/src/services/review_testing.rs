//! `coc.v1.ReviewTestingService`: past bugs of a repo, to test AI reviewers on.
//! The rules are `coc_native_core::review_testing`. Only answered here; Node
//! has no such service.

use std::path::Path;
use std::sync::Arc;

use coc_api::v1::{
    CreateReviewRulesPullRequestRequest, CreateReviewRulesPullRequestResponse, ReviewRuleTest,
    StartReviewRuleTestRequest, StartReviewRuleTestResponse,
    GetReviewTestCasesRequest, GetReviewTestCasesResponse, GetReviewTestRequest,
    GetReviewTestResponse, ListPastBugsRequest, ListPastBugsResponse, MergedPullRequest, PastBug,
    ReviewFinding, ReviewTest, ReviewTestCases, ReviewTestState, ReviewerScore,
    SetReviewTestCasesRequest, SetReviewTestCasesResponse, StartReviewTestRequest,
    StartReviewTestResponse, StopReviewTestRequest, StopReviewTestResponse, TestReview,
    TestReviewState, TestedReviewer,
};
use coc_native_core::dreams::{iso_from_millis, now_millis};
use coc_native_core::forge_git::repo::RepoGit;
use coc_native_core::review_testing::cases::{self, Cases};
use coc_native_core::ralph::json::Js;
use coc_native_core::review_testing::history::{Bug, History, Merged};
use coc_native_core::review_testing::rules::{self, RuleTest};
use coc_native_core::review_testing::test::{self, Outcome, Review, Reviewer, Test};
use coc_native_core::review_testing::{folder, review};
use coc_native_core::sqlite::Database;

use super::git_service::time;
use super::project_service::{text, with_database, Known};
use super::pull_request_service::{invalid, required};
use super::pull_request_state::{origin_id, Remotes};
use super::{failed, Answer, Code, ConnectError, Registry, ServiceContext};
use crate::chat_database::ChatDatabase;
use crate::chat_messages::Read;
use crate::live_config::LiveConfig;
use crate::pull_request_opener::Opener;
use crate::review_tests::{folders, Place, ReviewTests};
use crate::rpc::Upstream;

const SWITCH: &str = "reviewTesting";
const PAGE_SIZE: usize = 20;
/// Also how many bugs can be picked: each is traced again when it is.
const MAX_PAGE_SIZE: usize = 50;
const MAX_REVIEWERS: usize = 6;
const PROVIDERS: [&str; 3] = ["claude", "codex", "copilot"];

pub fn register(registry: &mut Registry, context: &ServiceContext) {
    let (Some(chats), Some(settings)) = (&context.stores.chats, &context.stores.settings) else {
        return;
    };
    let testing = Testing {
        chats: chats.clone(),
        settings: settings.clone(),
        remotes: Arc::default(),
        tests: ReviewTests::new(&context.node),
        node: context.node.clone(),
        opener: Opener::default(),
    };
    macro_rules! serve {
        ($($method:literal => $handler:ident),* $(,)?) => {$(
            let of = testing.clone();
            registry.register_unary(concat!("coc.v1.ReviewTestingService/", $method), move |req| {
                of.clone().$handler(req)
            });
        )*};
    }
    serve! {
        "ListPastBugs" => past_bugs,
        "GetReviewTestCases" => cases,
        "SetReviewTestCases" => set_cases,
        "StartReviewTest" => start_test,
        "GetReviewTest" => test,
        "StopReviewTest" => stop_test,
        "StartReviewRuleTest" => start_rule_test,
        "CreateReviewRulesPullRequest" => open_rules,
    }
}

#[derive(Clone)]
struct Testing {
    chats: ChatDatabase,
    settings: LiveConfig,
    remotes: Arc<Remotes>,
    tests: ReviewTests,
    node: Upstream,
    opener: Opener,
}

struct Repo<'a> {
    database: &'a Database,
    data_dir: &'a Path,
    origin: String,
    root: String,
}

fn refused(message: impl Into<String>) -> Answer {
    ConnectError::new(Code::FailedPrecondition, message).into()
}

impl Testing {
    /// Runs `work` for a registered repo, on a blocking thread.
    async fn run<T: Send + 'static>(
        self,
        repo_id: String,
        work: impl FnOnce(&Repo) -> Read<T> + Send + 'static,
    ) -> Read<T> {
        required(&repo_id, "repo_id")?;
        if !self.settings.feature(SWITCH) {
            return Err(refused("AI review is off. Turn it on in Admin > AI."));
        }
        with_database(&self.chats, move |database, data_dir| {
            let known = Known::read(database, data_dir.clone())?;
            let repo = known.get(&repo_id).ok_or_else(|| {
                ConnectError::new(Code::NotFound, format!("Repo {repo_id} not found"))
            })?;
            let origin = origin_id(database, &self.remotes, repo)?;
            let root = text(repo, "rootPath");
            work(&Repo { database, data_dir: &data_dir, origin, root })
        })
        .await
    }

    async fn past_bugs(self, req: ListPastBugsRequest) -> Read<ListPastBugsResponse> {
        let size = match usize::try_from(req.page_size) {
            Ok(0) => PAGE_SIZE,
            Ok(size) => size.min(MAX_PAGE_SIZE),
            Err(_) => return Err(invalid("page_size must not be negative")),
        };
        self.run(req.repo_id, move |repo| {
            repo.with_history(|history| {
                let fixes = history.fixes();
                // The token is the last fix gone through: new ones come before it.
                let from = match req.page_token.as_str() {
                    "" => 0,
                    last => fixes
                        .iter()
                        .position(|fix| fix.commit == last)
                        .map(|at| at + 1)
                        .ok_or_else(|| invalid("page_token is not valid"))?,
                };
                let to = fixes.len().min(from + size);
                let mut bugs = Vec::new();
                for fix in &fixes[from..to] {
                    let bug = history.trace(fix).map_err(|error| failed("tracing a fix", error))?;
                    bugs.extend(bug.map(past_bug));
                }
                let next =
                    if to < fixes.len() { fixes[to - 1].commit.clone() } else { String::new() };
                Ok(ListPastBugsResponse {
                    bugs,
                    next_page_token: next,
                    checked_fixes: to as i32,
                    total_fixes: fixes.len() as i32,
                })
            })
        })
        .await
    }

    async fn cases(self, req: GetReviewTestCasesRequest) -> Read<GetReviewTestCasesResponse> {
        self.run(req.repo_id, |repo| {
            let cases = cases::get(repo.database, &repo.origin)
                .map_err(|error| failed("reading the test cases", error))?;
            Ok(GetReviewTestCasesResponse { cases: Some(message(cases)) })
        })
        .await
    }

    async fn set_cases(self, req: SetReviewTestCasesRequest) -> Read<SetReviewTestCasesResponse> {
        if req.fix_commit_shas.len() > MAX_PAGE_SIZE {
            return Err(invalid(format!("Pick at most {MAX_PAGE_SIZE} bugs")));
        }
        self.run(req.repo_id, move |repo| {
            let cases = match req.fix_commit_shas.is_empty() {
                true => Cases::default(),
                false => repo.with_history(|history| picked(history, &req.fix_commit_shas))?,
            };
            cases::put(repo.database, &repo.origin, &cases, now_millis())
                .map_err(|error| failed("saving the test cases", error))?;
            Ok(SetReviewTestCasesResponse { cases: Some(message(cases)) })
        })
        .await
    }

    async fn start_test(self, req: StartReviewTestRequest) -> Read<StartReviewTestResponse> {
        let reviewers: Vec<Reviewer> = req.reviewers.into_iter().map(reviewer).collect();
        for (at, reviewer) in reviewers.iter().enumerate() {
            if !PROVIDERS.contains(&reviewer.provider.as_str()) {
                return Err(invalid(format!("{} can't review", reviewer.provider)));
            }
            if reviewers[..at].contains(reviewer) {
                return Err(invalid("each reviewer can be named once"));
            }
        }
        let Some(judge) = reviewers.first().filter(|_| reviewers.len() <= MAX_REVIEWERS).cloned()
        else {
            return Err(invalid(format!("Pick 1 to {MAX_REVIEWERS} reviewers")));
        };
        let providers: Vec<String> = reviewers.iter().map(|one| one.provider.clone()).collect();
        let prepared = self.clone().run(req.repo_id.clone(), move |repo| {
            let cases = cases::get(repo.database, &repo.origin)
                .map_err(|error| failed("reading the test cases", error))?;
            if cases.bugs.is_empty() {
                return Err(refused("Pick the past bugs to test on first."));
            }
            let before = latest(repo)?;
            let test = Test::new(cases, reviewers, judge, now_millis()).going_on(before);
            Ok((repo.place(), test))
        });
        let (place, test) = prepared.await?;
        for provider in providers {
            self.tests.launch(&provider).await.map_err(refused)?;
        }
        let started = self.tests.start(place, test).await;
        if !started.map_err(|error| failed("starting the review test", error))? {
            return Err(refused("A review test of this repo is running."));
        }
        Ok(StartReviewTestResponse { test: self.latest_tests(req.repo_id).await?.0 })
    }

    async fn test(self, req: GetReviewTestRequest) -> Read<GetReviewTestResponse> {
        let (test, rule_test) = self.latest_tests(req.repo_id).await?;
        Ok(GetReviewTestResponse { test, rule_test })
    }

    async fn stop_test(self, req: StopReviewTestRequest) -> Read<StopReviewTestResponse> {
        let origin = self.clone().run(req.repo_id.clone(), |repo| Ok(repo.origin.clone())).await?;
        self.tests.stop(&origin).await;
        let (test, rule_test) = self.latest_tests(req.repo_id).await?;
        Ok(StopReviewTestResponse { test, rule_test })
    }

    async fn start_rule_test(
        self,
        req: StartReviewRuleTestRequest,
    ) -> Read<StartReviewRuleTestResponse> {
        let at = usize::try_from(req.reviewer).map_err(|_| invalid("reviewer is not valid"))?;
        let prepared = self.clone().run(req.repo_id.clone(), move |repo| {
            let test = latest(repo)?.ok_or_else(|| refused("Test the reviewers first."))?;
            let provider = test.reviewers.get(at).map(|reviewer| reviewer.provider.clone());
            let provider = provider.ok_or_else(|| invalid("reviewer is not in the test"))?;
            let new = RuleTest::new(&test, at, now_millis()).ok_or_else(|| {
                refused("Rules need at least two pull requests whose bug this reviewer missed.")
            })?;
            Ok((repo.place(), provider, new.going_on(latest_rules(repo)?)))
        });
        let (place, provider, rules) = prepared.await?;
        self.tests.launch(&provider).await.map_err(refused)?;
        let started = self.tests.start_rules(place, rules).await;
        if !started.map_err(|error| failed("starting the rule test", error))? {
            return Err(refused("A review test of this repo is running."));
        }
        Ok(StartReviewRuleTestResponse { rule_test: self.latest_tests(req.repo_id).await?.1 })
    }

    async fn open_rules(
        self,
        req: CreateReviewRulesPullRequestRequest,
    ) -> Read<CreateReviewRulesPullRequestResponse> {
        let picked = review::clean_rules(&req.rules);
        if picked.is_empty() || picked.len() > review::MAX_RULES {
            return Err(invalid(format!("Pick 1 to {} rules", review::MAX_RULES)));
        }
        const TITLE: &str = "Add review rules";
        let tests = self.tests.clone();
        let made = self.clone().run(req.repo_id.clone(), move |repo| {
            if tests.is_running(&repo.origin, true) {
                return Err(refused("The rules are still being tested."));
            }
            let rules = current_rules(repo)?.ok_or_else(|| refused("Test rules first."))?;
            let place = repo.place();
            let git = RepoGit::open(repo.root.as_str(), None);
            let commit = folder::commit_rules(&git, &picked, TITLE, &folders(&place));
            let commit = commit.map_err(|error| failed("writing REVIEW.md", error))?;
            Ok((place, commit, pull_request_body(&rules, &picked)))
        });
        let (place, commit, body) = made.await?;
        let input = Js::obj(vec![
            ("repoRoot", Js::str(place.root.as_str())),
            ("title", Js::str(TITLE)),
            ("body", Js::Str(body)),
            ("commits", Js::str(commit.as_str())),
        ]);
        let opened = self.opener.create(&self.node, input).await;
        let opened = opened.map_err(|error| failed("opening the pull request", error.message))?;
        if let Js::Str(why) = opened.prop("refused").prop("message") {
            return Err(refused(why));
        }
        let url = opened.prop("url").js_string();
        let kept = self.clone().run(req.repo_id.clone(), move |repo| {
            let Some(mut rules) = current_rules(repo)? else { return Ok(()) };
            rules.pull_request = url;
            rules::put(repo.database, &repo.origin, &rules, now_millis())
                .map_err(|error| failed("saving the pull request", error))
        });
        kept.await?;
        let rule_test = self.latest_tests(req.repo_id).await?.1;
        Ok(CreateReviewRulesPullRequestResponse { rule_test })
    }

    async fn latest_tests(
        self,
        repo_id: String,
    ) -> Read<(Option<ReviewTest>, Option<ReviewRuleTest>)> {
        let tests = self.tests.clone();
        self.run(repo_id, move |repo| {
            // Asked first: a test that ends in between then still reads as running.
            let running = [false, true].map(|of_rules| tests.is_running(&repo.origin, of_rules));
            let rules = current_rules(repo)?.map(|rules| rule_test_message(rules, running[1]));
            Ok((latest(repo)?.map(|test| test_message(test, running[0])), rules))
        })
        .await
    }
}

fn latest_rules(repo: &Repo) -> Read<Option<RuleTest>> {
    rules::get(repo.database, &repo.origin).map_err(|error| failed("reading the rule test", error))
}

/// The rule test of the latest test, not of one before it.
fn current_rules(repo: &Repo) -> Read<Option<RuleTest>> {
    let of = latest(repo)?.map(|test| test.started_at);
    Ok(latest_rules(repo)?.filter(|rules| Some(rules.of) == of))
}

fn pull_request_body(rules: &RuleTest, picked: &[String]) -> String {
    let (before, after) = (rules.test.score(rules::BEFORE), rules.test.score(rules::AFTER));
    let missed = rules.learned_from.iter().map(|bug| bug.cause.number.to_string());
    let mut body = format!(
        "These rules come from bugs that an AI reviewer missed in pull requests {}.\n",
        missed.collect::<Vec<_>>().join(", ")
    );
    if rules.test.is_complete() {
        body += &format!(
            "\nOn other pull requests, it caught {} of {} bugs without them and {} of {} with them. \
False alarms went from {} to {}.\n",
            before.caught, before.bugs, after.caught, after.bugs, before.false_alarms, after.false_alarms
        );
        if picked != rules.rules {
            body += "The test had all suggested rules, in their first wording.\n";
        }
    }
    body
}

fn latest(repo: &Repo) -> Read<Option<Test>> {
    test::get(repo.database, &repo.origin).map_err(|error| failed("reading the review test", error))
}

impl Repo<'_> {
    fn place(&self) -> Place {
        Place {
            database: self.database.clone(),
            data_dir: self.data_dir.to_owned(),
            origin: self.origin.clone(),
            root: self.root.clone(),
        }
    }

    fn with_history<T>(&self, work: impl FnOnce(&History) -> Read<T>) -> Read<T> {
        let git = RepoGit::open(self.root.as_str(), None);
        work(&History::read(&git).map_err(refused)?)
    }
}

fn picked(history: &History, fixes: &[String]) -> Read<Cases> {
    let mut bugs: Vec<Bug> = Vec::new();
    for commit in fixes {
        let fix = history.by_commit(commit);
        let bug = match fix {
            Some(fix) => history.trace(fix).map_err(|error| failed("tracing a fix", error))?,
            None => None,
        };
        let bug = bug.ok_or_else(|| invalid(format!("{commit} fixes no known bug")))?;
        // Two fixes can point at one pull request; the same fix counts once.
        if !bugs.contains(&bug) {
            bugs.push(bug);
        }
    }
    let causes: Vec<Merged> = bugs.iter().map(|bug| bug.cause.clone()).collect();
    let clean = history
        .clean_ones(&causes)
        .map_err(|error| failed("looking for pull requests without a bug", error))?;
    Ok(Cases { bugs, clean })
}

fn message(cases: Cases) -> ReviewTestCases {
    ReviewTestCases {
        bugs: cases.bugs.into_iter().map(past_bug).collect(),
        clean: cases.clean.into_iter().map(pull_request).collect(),
    }
}

fn past_bug(bug: Bug) -> PastBug {
    PastBug {
        cause: Some(pull_request(bug.cause)),
        fix: Some(pull_request(bug.fix)),
        confidence: bug.share,
    }
}

fn pull_request(merged: Merged) -> MergedPullRequest {
    MergedPullRequest {
        number: merged.number as i32,
        title: merged.title,
        commit_sha: merged.commit,
        base_sha: merged.base,
        merged_at: time(&merged.merged_at),
    }
}

fn reviewer(asked: TestedReviewer) -> Reviewer {
    Reviewer { provider: asked.provider, model: asked.model, effort: asked.effort }
}

fn state(test: &Test, running: bool) -> i32 {
    let state = match (running, test.is_complete()) {
        (true, _) => ReviewTestState::Running,
        (false, true) => ReviewTestState::Done,
        (false, false) => ReviewTestState::Stopped,
    };
    state as i32
}

fn scores(test: &Test) -> Vec<ReviewerScore> {
    let best = test.best();
    let scores = test.reviewers.iter().enumerate().map(|(at, reviewer)| {
        let score = test.score(at);
        let reviewer = reviewer.clone();
        ReviewerScore {
            reviewer: Some(TestedReviewer {
                provider: reviewer.provider,
                model: reviewer.model,
                effort: reviewer.effort,
            }),
            caught_bugs: score.caught as i32,
            bugs: score.bugs as i32,
            false_alarms: score.false_alarms as i32,
            clean_pull_requests: score.clean as i32,
            failed_reviews: score.failed as i32,
            seconds: (score.seconds / score.done.max(1)) as i32,
            is_clearly_best: best == Some(at),
        }
    });
    scores.collect()
}

fn rule_test_message(rules: RuleTest, running: bool) -> ReviewRuleTest {
    let test = &rules.test;
    let mut both = scores(test).into_iter();
    let again = test.reviews.iter().filter(|review| review.reviewer == rules::AFTER);
    let failure = again.clone().find_map(|review| match &review.outcome {
        Some(Outcome::Failed(error)) => Some(error.clone()),
        _ => None,
    });
    ReviewRuleTest {
        state: state(test, running),
        before: both.next(),
        after: both.next(),
        done_reviews: test.score(rules::AFTER).done as i32,
        total_reviews: again.count() as i32,
        error: failure.unwrap_or(rules.error),
        rules: rules.rules,
        learned_from: rules.learned_from.into_iter().map(past_bug).collect(),
        pull_request_url: rules.pull_request,
    }
}

fn test_message(test: Test, running: bool) -> ReviewTest {
    ReviewTest {
        state: state(&test, running),
        started_at: time(&iso_from_millis(test.started_at)),
        scores: scores(&test),
        reviews: test.reviews.iter().map(|review| review_message(&test, review)).collect(),
        cases: Some(message(test.cases)),
    }
}

fn review_message(test: &Test, review: &Review) -> TestReview {
    let told = TestReview {
        reviewer: review.reviewer as i32,
        commit_sha: review.commit.clone(),
        state: TestReviewState::Pending as i32,
        ..TestReview::default()
    };
    match &review.outcome {
        None => told,
        Some(Outcome::Failed(error)) => {
            TestReview { state: TestReviewState::Failed as i32, error: error.clone(), ..told }
        }
        Some(Outcome::Done { findings, caught, .. }) => {
            let fixes = test.fixes(&review.commit);
            let caught = fixes.iter().zip(caught).filter(|(_, finding)| finding.is_some());
            let findings = findings.iter().map(|finding| ReviewFinding {
                path: finding.file.clone(),
                line: finding.line as i32,
                is_serious: finding.serious,
                text: finding.text.clone(),
            });
            TestReview {
                state: TestReviewState::Done as i32,
                findings: findings.collect(),
                caught_fix_shas: caught.map(|(fix, _)| fix.commit.clone()).collect(),
                ..told
            }
        }
    }
}
