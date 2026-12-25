//! A test of reviewers on a repo's [`Cases`]: every reviewer reviews every pull
//! request once. The latest test of a repo is kept, also when it stopped
//! halfway, so that it can go on.

use serde::{Deserialize, Serialize};

use super::cases::{documents, Cases};
use super::history::Merged;
use super::review::Finding;
use crate::sqlite::Database;

const ID: &str = "test";

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct Reviewer {
    /// `claude`, `codex` or `copilot`.
    pub provider: String,
    /// The provider's own choice when empty.
    pub model: String,
    pub effort: String,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Test {
    pub started_at: i64,
    pub reviewers: Vec<Reviewer>,
    /// Who compares findings with the fix: the same for all reviewers.
    pub judge: Reviewer,
    pub cases: Cases,
    pub reviews: Vec<Review>,
}

/// One reviewer on one pull request.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct Review {
    /// Its place in [`Test::reviewers`].
    pub reviewer: usize,
    /// The pull request's.
    pub commit: String,
    pub outcome: Option<Outcome>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Outcome {
    Done {
        findings: Vec<Finding>,
        /// For each bug that the pull request caused, in the order of the
        /// cases, the finding that names it.
        caught: Vec<Option<usize>>,
        seconds: u32,
    },
    Failed(String),
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Score {
    pub caught: u32,
    /// How many bugs were looked for so far.
    pub bugs: u32,
    /// Findings in pull requests without a known bug.
    pub false_alarms: u32,
    pub clean: u32,
    pub failed: u32,
    pub done: u32,
    /// Of all its finished reviews.
    pub seconds: u32,
}

impl Test {
    pub fn new(cases: Cases, reviewers: Vec<Reviewer>, judge: Reviewer, now_ms: i64) -> Self {
        let mut commits: Vec<&String> = Vec::new();
        for merged in cases.bugs.iter().map(|bug| &bug.cause).chain(&cases.clean) {
            if !commits.contains(&&merged.commit) {
                commits.push(&merged.commit);
            }
        }
        // Pull request by pull request, so that a test that stops halfway has
        // compared the reviewers on the same ones.
        let reviews = commits.iter().flat_map(|commit| {
            let review = |reviewer| Review { reviewer, commit: commit.to_string(), outcome: None };
            (0..reviewers.len()).map(review)
        });
        let reviews = reviews.collect();
        Self { started_at: now_ms, reviewers, judge, cases, reviews }
    }

    /// The same test with what `before` already has, unless that was another
    /// test or is complete.
    pub fn going_on(mut self, before: Option<Test>) -> Self {
        let Some(before) = before else { return self };
        let same = (&before.cases, &before.reviewers, &before.judge)
            == (&self.cases, &self.reviewers, &self.judge);
        if same && !before.is_complete() {
            self.started_at = before.started_at;
            self.reviews = before.reviews;
            for review in &mut self.reviews {
                if matches!(review.outcome, Some(Outcome::Failed(_))) {
                    review.outcome = None;
                }
            }
        }
        self
    }

    /// Every review is done; a failed one isn't.
    pub fn is_complete(&self) -> bool {
        self.reviews.iter().all(|review| matches!(review.outcome, Some(Outcome::Done { .. })))
    }

    pub fn change(&self, commit: &str) -> Option<&Merged> {
        let mut causes = self.cases.bugs.iter().map(|bug| &bug.cause);
        causes
            .find(|merged| merged.commit == commit)
            .or_else(|| self.cases.clean.iter().find(|merged| merged.commit == commit))
    }

    /// The fixes of what the pull request broke.
    pub fn fixes(&self, commit: &str) -> Vec<&Merged> {
        let bugs = self.cases.bugs.iter().filter(|bug| bug.cause.commit == commit);
        bugs.map(|bug| &bug.fix).collect()
    }

    pub fn score(&self, reviewer: usize) -> Score {
        let mut score = Score::default();
        for review in self.reviews.iter().filter(|review| review.reviewer == reviewer) {
            match &review.outcome {
                Some(Outcome::Done { findings, caught, seconds }) => {
                    score.bugs += caught.len() as u32;
                    score.caught += caught.iter().flatten().count() as u32;
                    score.done += 1;
                    score.seconds += seconds;
                    if caught.is_empty() {
                        score.clean += 1;
                        score.false_alarms += findings.len() as u32;
                    }
                }
                Some(Outcome::Failed(_)) => score.failed += 1,
                None => {}
            }
        }
        score
    }

    /// The reviewer that caught clearly more of the bugs than each other one,
    /// more than chance explains. `None` while that is open.
    pub fn best(&self) -> Option<usize> {
        let beats = |one: usize, other: usize| {
            let (mut more, mut fewer) = (0, 0);
            for (a, b) in self.caught(one).into_iter().zip(self.caught(other)) {
                match (a, b) {
                    (Some(true), Some(false)) => more += 1,
                    (Some(false), Some(true)) => fewer += 1,
                    _ => {}
                }
            }
            more > fewer && chance(fewer, more + fewer) < 0.05
        };
        let all = 0..self.reviewers.len();
        let best = |one: &usize| all.clone().all(|other| other == *one || beats(*one, other));
        all.clone().find(best).filter(|_| self.reviewers.len() > 1)
    }

    /// Whether the reviewer caught each bug; `None` where it has no answer.
    fn caught(&self, reviewer: usize) -> Vec<Option<bool>> {
        let mut all = Vec::new();
        for review in self.reviews.iter().filter(|review| review.reviewer == reviewer) {
            match &review.outcome {
                Some(Outcome::Done { caught, .. }) => {
                    all.extend(caught.iter().map(|finding| Some(finding.is_some())));
                }
                _ => all.extend(self.fixes(&review.commit).iter().map(|_| None)),
            }
        }
        all
    }
}

/// How likely one side of `of` even coin flips comes up `fewer` times or less
/// (a two-sided sign test).
fn chance(fewer: u32, of: u32) -> f64 {
    let mut ways = 1.0;
    let mut sum = 1.0;
    for k in 1..=fewer {
        ways = ways * f64::from(of - k + 1) / f64::from(k);
        sum += ways;
    }
    2.0 * sum / 2f64.powi(of as i32)
}

/// The latest test of a repo's reviewers.
pub fn get(database: &Database, origin: &str) -> Result<Option<Test>, String> {
    let stored = documents(database)?.get(origin, ID).map_err(|error| error.to_string())?;
    let read = |text: String| serde_json::from_str(&text);
    stored.map(read).transpose().map_err(|error| format!("The stored review test: {error}"))
}

pub fn put(database: &Database, origin: &str, test: &Test, now_ms: i64) -> Result<(), String> {
    let text = serde_json::to_string(test).map_err(|error| error.to_string())?;
    let documents = documents(database)?;
    documents.put(origin, ID, &text, now_ms).map_err(|error| error.to_string())
}

#[cfg(test)]
mod tests {
    use super::super::history::Bug;
    use super::*;

    fn merged(number: u32) -> Merged {
        let text = |kind: &str| format!("{kind}{number}");
        Merged {
            number,
            title: text("PR "),
            commit: text("c"),
            base: text("b"),
            merged_at: String::new(),
        }
    }

    /// Bugs caused by 1, 1 and then 2…, and `clean` other pull requests.
    fn test(bugs: u32, clean: u32, reviewers: usize) -> Test {
        let bug = |at: u32| Bug { cause: merged(at.max(1)), fix: merged(100 + at), share: 1.0 };
        let cases = Cases {
            bugs: (0..bugs).map(bug).collect(),
            clean: (0..clean).map(|at| merged(50 + at)).collect(),
        };
        let reviewer = |at| Reviewer { provider: format!("p{at}"), ..Reviewer::default() };
        Test::new(cases, (0..reviewers).map(reviewer).collect(), reviewer(0), 1)
    }

    /// `catches` of a reviewer for one pull request.
    fn answer(test: &mut Test, reviewer: usize, commit: &str, catches: bool) {
        let caught = test.fixes(commit).iter().map(|_| catches.then_some(0)).collect();
        let finding = Finding { file: "a".into(), line: 1, serious: true, text: "t".into() };
        let mut reviews = test.reviews.iter_mut();
        let review = reviews.find(|review| review.reviewer == reviewer && review.commit == commit);
        let findings = if catches { vec![finding] } else { Vec::new() };
        review.unwrap().outcome = Some(Outcome::Done { findings, caught, seconds: 5 });
    }

    #[test]
    fn every_reviewer_gets_every_pull_request_once() {
        let mut test = test(3, 1, 2);
        let order: Vec<_> = test.reviews.iter().map(|r| (r.commit.as_str(), r.reviewer)).collect();
        assert_eq!(order, [("c1", 0), ("c1", 1), ("c2", 0), ("c2", 1), ("c50", 0), ("c50", 1)]);
        answer(&mut test, 0, "c1", true);
        answer(&mut test, 0, "c2", false);
        answer(&mut test, 0, "c50", true);
        test.reviews[1].outcome = Some(Outcome::Failed("down".into()));
        let score = Score {
            caught: 2,
            bugs: 3,
            false_alarms: 1,
            clean: 1,
            failed: 0,
            done: 3,
            seconds: 15,
        };
        assert_eq!(test.score(0), score);
        assert_eq!(test.score(1), Score { failed: 1, ..Score::default() });
    }

    #[test]
    fn a_test_that_stopped_goes_on_where_it_was() {
        let mut stopped = test(2, 0, 2);
        answer(&mut stopped, 0, "c1", true);
        stopped.reviews[1].outcome = Some(Outcome::Failed("down".into()));
        let mut goes_on = Test { started_at: 9, ..test(2, 0, 2) }.going_on(Some(stopped.clone()));
        assert_eq!(goes_on.started_at, 1);
        assert_eq!(goes_on.reviews[0], stopped.reviews[0]);
        assert_eq!(goes_on.reviews[1].outcome, None);

        assert!(test(2, 0, 3).going_on(Some(stopped)).reviews.iter().all(|r| r.outcome.is_none()));
        answer(&mut goes_on, 1, "c1", true);
        assert!(goes_on.is_complete());
        assert_eq!(test(2, 0, 2).going_on(Some(goes_on)).reviews[0].outcome, None, "a new one");
    }

    #[test]
    fn the_best_reviewer_is_better_than_chance_explains() {
        let race = |lead: u32, behind: u32| {
            let mut test = test(20, 0, 2);
            for at in 1..20 {
                answer(&mut test, 0, &format!("c{at}"), (2..2 + lead).contains(&at));
                answer(&mut test, 1, &format!("c{at}"), at >= 20 - behind);
            }
            test.best()
        };
        assert_eq!(race(5, 0), None);
        assert_eq!(race(6, 0), Some(0));
        assert_eq!(race(8, 1), Some(0));
        assert_eq!(race(7, 1), None);
        assert_eq!(race(0, 6), Some(1));
        assert_eq!(race(3, 3), None);
        assert_eq!(test(20, 0, 1).best(), None, "nobody to compare with");
    }
}
