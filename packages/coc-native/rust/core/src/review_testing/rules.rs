//! Rules learned from bugs that a reviewer missed. They are tested on the other
//! pull requests only: a rule always finds the bug it was written for.

use serde::{Deserialize, Serialize};

use super::cases::{documents, Cases};
use super::history::Bug;
use super::test::{Outcome, Review, Test};
use crate::sqlite::Database;

const ID: &str = "rules";
/// More than that say little new, and the answer takes longer.
const MAX_LEARNED: usize = 10;
/// The places of the reviewer without and with the rules in [`RuleTest::test`].
pub const BEFORE: usize = 0;
pub const AFTER: usize = 1;

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RuleTest {
    /// When the reviewers' test began that it belongs to.
    pub of: i64,
    pub learned_from: Vec<Bug>,
    /// Empty until they are written.
    pub rules: Vec<String>,
    /// Why they could not be written.
    pub error: String,
    /// The reviewer twice: as it did before, and with the rules.
    pub test: Test,
    pub pull_request: String,
}

impl RuleTest {
    /// What `reviewer` of `test` can learn from; `None` when it missed too few
    /// bugs to learn from some and be tested on others.
    pub fn new(test: &Test, reviewer: usize, now_ms: i64) -> Option<Self> {
        let who = test.reviewers.get(reviewer)?.clone();
        let done: Vec<&Review> = test
            .reviews
            .iter()
            .filter(|review| review.reviewer == reviewer)
            .filter(|review| matches!(review.outcome, Some(Outcome::Done { .. })))
            .collect();
        let missed: Vec<&String> = done
            .iter()
            .filter(|review| match &review.outcome {
                Some(Outcome::Done { caught, .. }) => caught.iter().any(Option::is_none),
                _ => false,
            })
            .map(|review| &review.commit)
            .collect();
        if missed.len() < 2 {
            return None;
        }
        // Every other one, so that both halves are as old.
        let learned: Vec<_> = missed.into_iter().skip(1).step_by(2).take(MAX_LEARNED).collect();
        let is_left = |commit: &String| {
            !learned.contains(&commit) && done.iter().any(|r| r.commit == *commit)
        };
        let (bugs, clean) = (&test.cases.bugs, &test.cases.clean);
        let cases = Cases {
            bugs: bugs.iter().filter(|bug| is_left(&bug.cause.commit)).cloned().collect(),
            clean: clean.iter().filter(|merged| is_left(&merged.commit)).cloned().collect(),
        };
        let learned_from =
            bugs.iter().filter(|bug| learned.contains(&&bug.cause.commit)).cloned().collect();
        let mut again = Test::new(cases, vec![who.clone(), who], test.judge.clone(), now_ms);
        for review in again.reviews.iter_mut().filter(|review| review.reviewer == BEFORE) {
            let before = done.iter().find(|before| before.commit == review.commit);
            review.outcome = before.and_then(|before| before.outcome.clone());
        }
        Some(Self {
            of: test.started_at,
            learned_from,
            rules: Vec::new(),
            error: String::new(),
            test: again,
            pull_request: String::new(),
        })
    }

    /// The same with what `before` already has, unless that is another one or is
    /// complete.
    pub fn going_on(mut self, before: Option<RuleTest>) -> Self {
        let Some(before) = before else { return self };
        if before.of == self.of && before.learned_from == self.learned_from {
            let test = self.test.clone().going_on(Some(before.test));
            if test.started_at != self.test.started_at {
                self.rules = before.rules;
                self.test = test;
            }
        }
        self
    }
}

/// The latest rule test of a repo.
pub fn get(database: &Database, origin: &str) -> Result<Option<RuleTest>, String> {
    let stored = documents(database)?.get(origin, ID).map_err(|error| error.to_string())?;
    let read = |text: String| serde_json::from_str(&text);
    stored.map(read).transpose().map_err(|error| format!("The stored rule test: {error}"))
}

pub fn put(database: &Database, origin: &str, rules: &RuleTest, now_ms: i64) -> Result<(), String> {
    let text = serde_json::to_string(rules).map_err(|error| error.to_string())?;
    let documents = documents(database)?;
    documents.put(origin, ID, &text, now_ms).map_err(|error| error.to_string())
}

#[cfg(test)]
mod tests {
    use super::super::history::Merged;
    use super::super::test::Reviewer;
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

    /// Bugs of 1 to 6, of which `caught` are caught, and one clean pull request.
    fn tested(caught: &[u32]) -> Test {
        let bug = |at| Bug { cause: merged(at), fix: merged(100 + at), share: 1.0 };
        let cases = Cases { bugs: (1..=6).map(bug).collect(), clean: vec![merged(50)] };
        let reviewer = |name: &str| Reviewer { provider: name.into(), ..Reviewer::default() };
        let reviewers = vec![reviewer("claude"), reviewer("codex")];
        let mut test = Test::new(cases, reviewers, reviewer("claude"), 7);
        for review in test.reviews.iter_mut().filter(|review| review.reviewer == 1) {
            let number: u32 = review.commit[1..].parse().unwrap();
            let caught = match number {
                50 => Vec::new(),
                number => vec![caught.contains(&number).then_some(0)],
            };
            review.outcome = Some(Outcome::Done { findings: Vec::new(), caught, seconds: 1 });
        }
        test
    }

    fn causes(bugs: &[Bug]) -> Vec<u32> {
        bugs.iter().map(|bug| bug.cause.number).collect()
    }

    #[test]
    fn rules_are_tested_on_what_they_were_not_learned_from() {
        let rules = RuleTest::new(&tested(&[2, 5]), 1, 9).unwrap();
        assert_eq!(causes(&rules.learned_from), [3, 6]);
        assert_eq!(causes(&rules.test.cases.bugs), [1, 2, 4, 5]);
        assert_eq!(rules.test.cases.clean.len(), 1);
        assert_eq!(rules.of, 7);
        let (before, after) = (rules.test.score(BEFORE), rules.test.score(AFTER));
        assert_eq!((before.caught, before.bugs, before.clean), (2, 4, 1));
        assert_eq!((after.done, rules.test.reviewers[AFTER].provider.as_str()), (0, "codex"));
    }

    #[test]
    fn one_missed_bug_is_not_enough() {
        assert_eq!(RuleTest::new(&tested(&[1, 2, 3, 4, 5]), 1, 9), None);
        assert!(RuleTest::new(&tested(&[1, 2, 3, 4]), 1, 9).is_some());
        assert_eq!(RuleTest::new(&tested(&[]), 0, 9), None, "nothing reviewed");
        assert_eq!(RuleTest::new(&tested(&[]), 2, 9), None, "no such reviewer");
    }

    #[test]
    fn a_stopped_one_goes_on_with_its_rules() {
        let new = || RuleTest::new(&tested(&[]), 1, 9).unwrap();
        let mut stopped = RuleTest { rules: vec!["A".into()], error: "x".into(), ..new() };
        stopped.test.started_at = 8;
        let goes_on = new().going_on(Some(stopped.clone()));
        assert_eq!((goes_on.rules.len(), goes_on.error.as_str()), (1, ""));
        let other = RuleTest { of: 6, ..stopped.clone() };
        assert!(new().going_on(Some(other)).rules.is_empty());
        for review in &mut stopped.test.reviews {
            let caught = Vec::new();
            review.outcome = Some(Outcome::Done { findings: Vec::new(), caught, seconds: 1 });
        }
        assert!(new().going_on(Some(stopped)).rules.is_empty(), "a complete one starts anew");
    }
}
