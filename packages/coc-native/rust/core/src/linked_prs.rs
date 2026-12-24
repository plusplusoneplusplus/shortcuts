//! The rules of a big task built as linked pull requests: whether a plan
//! holds, and what happens to its parts next.
//!
//! Each part has a thread, a sandbox and a pull request of its own, and is
//! built on main or on one earlier part. A part whose lower part is still open
//! starts from that part's branch and its pull request points there, so it
//! shows only its own changes. Once the lower part has merged, the part moves
//! onto main and merges in its turn. Nothing ever merges into another part's
//! branch.
//!
//! [`next_steps`] only decides. Its caller reads the parts, carries the steps
//! out and asks again. [`moves`] carries out [`Step::Move`]; [`plans`]
//! keeps the plans and [`runner`] is that caller.

use std::collections::HashSet;

use serde::{Deserialize, Serialize};

pub mod moves;
pub mod plans;
pub mod runner;

/// How many parts are in the works at a time, from their start to their merge.
pub const MAX_OPEN_PARTS: usize = 3;

/// One part of a plan the user approves.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PlannedPart {
    pub id: String,
    pub title: String,
    /// The earlier part it needs; `None` starts from main.
    pub builds_on: Option<String>,
}

/// What a branch starts from, and where a pull request points.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Base {
    Main,
    /// The branch of the part with this id.
    Part(String),
}

/// The checks of a pull request's head commit.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Checks {
    /// Not all of them have reported, or none has yet.
    Pending,
    Passed,
    Failed,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PartPullRequest {
    pub target: Base,
    /// The commit at the tip of its branch.
    pub head: String,
    pub checks: Checks,
    pub conflicts: bool,
    /// Closed without merging.
    pub closed: bool,
}

/// A part whose thread has started and whose changes have not merged.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct OpenPart {
    /// Its thread is running or has messages waiting, so its sandbox is in use.
    pub busy: bool,
    /// It gave up and waits for the user.
    pub stuck: bool,
    /// What its branch was last put on, and the commit its own commits follow.
    pub sits_on: Base,
    pub own_from: String,
    pub pull_request: Option<PartPullRequest>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Progress {
    NotStarted,
    Open(OpenPart),
    Merged,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Part {
    pub id: String,
    pub builds_on: Option<String>,
    pub progress: Progress,
}

/// Something to do for the part with the id `part`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Step {
    /// Start its thread, with a sandbox on `from`.
    Start { part: String, from: Base },
    /// Point its pull request at `to`.
    Retarget { part: String, to: Base },
    /// Put the commits after `own_from` onto the tip of `onto`.
    Move { part: String, onto: Base, own_from: String },
    /// Merge its pull request into main, if its tip is still `head`.
    Merge { part: String, head: String },
}

/// What the project page shows for a part.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum PartState {
    /// Not started, or held by a stuck part below it.
    #[default]
    Waiting,
    Working,
    /// Its own work is done; it waits for its checks or its turn to merge.
    Ready,
    Merged,
    Stuck,
}

/// Why a plan can't be used. Parts are listed in the order they merge, so a
/// part only builds on one before it, which also rules out circles.
pub fn check_plan(parts: &[PlannedPart]) -> Result<(), String> {
    if parts.is_empty() {
        return Err("The plan has no parts".into());
    }
    let mut earlier = HashSet::new();
    for (index, part) in parts.iter().enumerate() {
        let number = index + 1;
        if part.id.trim().is_empty() {
            return Err(format!("Part {number} has no id"));
        }
        if part.title.trim().is_empty() {
            return Err(format!("Part {number} has no title"));
        }
        if let Some(below) = part.builds_on.as_deref().filter(|id| !earlier.contains(id)) {
            return Err(format!(
                "Part {number} builds on \"{below}\", which is not an earlier part"
            ));
        }
        if !earlier.insert(part.id.as_str()) {
            return Err(format!("Two parts have the id \"{}\"", part.id));
        }
    }
    Ok(())
}

/// What can be done now, in plan order. `parts` come from a plan that passed
/// [`check_plan`]. Call again once the steps are done or something changed.
pub fn next_steps(parts: &[Part]) -> Vec<Step> {
    let mut steps = Vec::new();
    let mut open = parts.iter().filter(|part| matches!(part.progress, Progress::Open(_))).count();
    let mut merging = false;
    for part in parts {
        if held(parts, part) {
            continue;
        }
        let id = || part.id.clone();
        let base = wanted_base(parts, part);
        match &part.progress {
            Progress::Merged => {}
            Progress::NotStarted => {
                if open < MAX_OPEN_PARTS && can_build_on(parts, &base) {
                    open += 1;
                    steps.push(Step::Start { part: id(), from: base });
                }
            }
            Progress::Open(work) => {
                // The target changes first: CI that only runs for main starts
                // on a push, and the move is that push.
                if work.pull_request.as_ref().is_some_and(|pr| pr.target != base) {
                    steps.push(Step::Retarget { part: id(), to: base });
                } else if work.busy {
                    // Its sandbox and branch belong to its thread for now.
                } else if !in_place(parts, part) {
                    if below_is_settled(parts, &base) {
                        let own_from = work.own_from.clone();
                        steps.push(Step::Move { part: id(), onto: base, own_from });
                    }
                } else if let Some(pr) = mergeable(work).filter(|_| !merging) {
                    // One at a time, so the next one is judged on the new main.
                    merging = true;
                    steps.push(Step::Merge { part: id(), head: pr.head.clone() });
                }
            }
        }
    }
    steps
}

/// The state of each part, in the order given.
pub fn part_states(parts: &[Part]) -> Vec<PartState> {
    let state = |part: &Part| match &part.progress {
        Progress::Merged => PartState::Merged,
        Progress::Open(work) if is_stuck(work) => PartState::Stuck,
        _ if held(parts, part) => PartState::Waiting,
        Progress::NotStarted => PartState::Waiting,
        Progress::Open(work) => match &work.pull_request {
            Some(pr) if !work.busy && !pr.conflicts && pr.checks != Checks::Failed => {
                PartState::Ready
            }
            _ => PartState::Working,
        },
    };
    parts.iter().map(state).collect()
}

fn find<'a>(parts: &'a [Part], id: &str) -> Option<&'a Part> {
    parts.iter().find(|part| part.id == id)
}

fn below<'a>(parts: &'a [Part], part: &Part) -> Option<&'a Part> {
    find(parts, part.builds_on.as_deref()?)
}

/// A pull request closed by hand is the user's word that the part is not
/// wanted as it is, so it stops what builds on it too.
fn is_stuck(work: &OpenPart) -> bool {
    work.stuck || work.pull_request.as_ref().is_some_and(|pr| pr.closed)
}

/// Whether the part, or one below it, is stuck.
fn held(parts: &[Part], part: &Part) -> bool {
    match &part.progress {
        Progress::Merged => return false,
        Progress::Open(work) if is_stuck(work) => return true,
        _ => {}
    }
    below(parts, part).is_some_and(|below| held(parts, below))
}

/// The part below it until that has merged, main from then on.
fn wanted_base(parts: &[Part], part: &Part) -> Base {
    match below(parts, part) {
        Some(below) if below.progress != Progress::Merged => Base::Part(below.id.clone()),
        _ => Base::Main,
    }
}

/// The pull request of the open part a base names.
fn pull_request_of<'a>(parts: &'a [Part], base: &Base) -> Option<&'a PartPullRequest> {
    let Base::Part(id) = base else { return None };
    match &find(parts, id)?.progress {
        Progress::Open(work) => work.pull_request.as_ref(),
        _ => None,
    }
}

fn can_build_on(parts: &[Part], base: &Base) -> bool {
    *base == Base::Main || pull_request_of(parts, base).is_some()
}

/// Whether the part's branch sits where it should: on main, or on the newest
/// commit of the part below it. Main moving on is no reason to move a part.
fn in_place(parts: &[Part], part: &Part) -> bool {
    let Progress::Open(work) = &part.progress else { return true };
    let base = wanted_base(parts, part);
    work.sits_on == base
        && (base == Base::Main
            || pull_request_of(parts, &base).is_none_or(|pr| pr.head == work.own_from))
}

/// Whether a part can move onto `base` without having to move again at once:
/// the part there is idle, and so in place itself.
fn below_is_settled(parts: &[Part], base: &Base) -> bool {
    let Base::Part(id) = base else { return true };
    let Some(part) = find(parts, id) else { return false };
    let Progress::Open(work) = &part.progress else { return false };
    !work.busy && in_place(parts, part) && below_is_settled(parts, &wanted_base(parts, part))
}

/// The part's pull request when it can merge into main now.
fn mergeable(work: &OpenPart) -> Option<&PartPullRequest> {
    work.pull_request.as_ref().filter(|pr| {
        work.sits_on == Base::Main
            && pr.target == Base::Main
            && pr.checks == Checks::Passed
            && !pr.conflicts
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn on(id: &str) -> Base {
        Base::Part(id.into())
    }

    fn part(id: &str, builds_on: Option<&str>, progress: Progress) -> Part {
        Part { id: id.into(), builds_on: builds_on.map(Into::into), progress }
    }

    /// An idle part on `base`, its pull request passing and pointing there.
    fn open(base: Base, own_from: &str, head: &str) -> OpenPart {
        OpenPart {
            busy: false,
            stuck: false,
            sits_on: base.clone(),
            own_from: own_from.into(),
            pull_request: Some(PartPullRequest {
                target: base,
                head: head.into(),
                checks: Checks::Passed,
                conflicts: false,
                closed: false,
            }),
        }
    }

    fn pr(work: &mut OpenPart) -> &mut PartPullRequest {
        work.pull_request.as_mut().unwrap()
    }

    fn start(part: &str, from: Base) -> Step {
        Step::Start { part: part.into(), from }
    }

    fn merge(part: &str, head: &str) -> Step {
        Step::Merge { part: part.into(), head: head.into() }
    }

    fn put(part: &str, onto: Base, own_from: &str) -> Step {
        Step::Move { part: part.into(), onto, own_from: own_from.into() }
    }

    /// a, then b on a, then c on b.
    fn chain(a: Progress, b: Progress, c: Progress) -> Vec<Part> {
        vec![part("a", None, a), part("b", Some("a"), b), part("c", Some("b"), c)]
    }

    #[test]
    fn a_plan_lists_parts_after_what_they_build_on() {
        let planned = |id: &str, title: &str, builds_on: Option<&str>| PlannedPart {
            id: id.into(),
            title: title.into(),
            builds_on: builds_on.map(Into::into),
        };
        let a = || planned("a", "A", None);
        assert_eq!(
            check_plan(&[a(), planned("b", "B", Some("a")), planned("c", "C", None)]),
            Ok(())
        );
        let error = |parts: &[PlannedPart]| check_plan(parts).unwrap_err();
        assert_eq!(error(&[]), "The plan has no parts");
        assert_eq!(error(&[planned(" ", "A", None)]), "Part 1 has no id");
        assert_eq!(error(&[a(), planned("b", "", None)]), "Part 2 has no title");
        assert_eq!(error(&[a(), a()]), "Two parts have the id \"a\"");
        let not_earlier = "Part 1 builds on \"b\", which is not an earlier part";
        assert_eq!(
            error(&[planned("a", "A", Some("b")), planned("b", "B", Some("a"))]),
            not_earlier
        );
        assert_eq!(error(&[planned("b", "B", Some("b"))]), not_earlier);
    }

    #[test]
    fn a_part_starts_once_the_one_below_has_a_pull_request() {
        let mut a = open(Base::Main, "m1", "a1");
        a.busy = true;
        let opened = a.clone();
        a.pull_request = None;
        let parts = |a| {
            let mut parts = chain(a, Progress::NotStarted, Progress::NotStarted);
            parts.push(part("d", None, Progress::NotStarted));
            parts
        };
        assert_eq!(
            next_steps(&parts(Progress::NotStarted)),
            [start("a", Base::Main), start("d", Base::Main)]
        );
        assert_eq!(next_steps(&parts(Progress::Open(a))), [start("d", Base::Main)]);
        assert_eq!(
            next_steps(&parts(Progress::Open(opened))),
            [start("b", on("a")), start("d", Base::Main)]
        );
        assert_eq!(
            next_steps(&parts(Progress::Merged)),
            [start("b", Base::Main), start("d", Base::Main)]
        );
    }

    #[test]
    fn only_a_few_parts_are_open_at_a_time() {
        let ids = ["a", "b", "c", "d", "e"];
        let mut parts: Vec<Part> =
            ids.iter().map(|id| part(id, None, Progress::NotStarted)).collect();
        assert_eq!(next_steps(&parts).len(), MAX_OPEN_PARTS);
        let mut busy = open(Base::Main, "m1", "a1");
        busy.busy = true;
        parts[0].progress = Progress::Merged;
        parts[1].progress = Progress::Open(busy);
        assert_eq!(next_steps(&parts), [start("c", Base::Main), start("d", Base::Main)]);
    }

    #[test]
    fn a_change_moves_the_parts_above_it_one_after_another() {
        let mut a = open(Base::Main, "m1", "a2");
        pr(&mut a).checks = Checks::Pending;
        let b = open(on("a"), "a1", "b1");
        let c = open(on("b"), "b1", "c1");
        let steps = |a: &OpenPart, b: &OpenPart, c: &OpenPart| {
            let open = |work: &OpenPart| Progress::Open(work.clone());
            next_steps(&chain(open(a), open(b), open(c)))
        };
        // c waits, because b's move gives it a new commit to sit on.
        assert_eq!(steps(&a, &b, &c), [put("b", on("a"), "a1")]);
        let moved = open(on("a"), "a2", "b2");
        assert_eq!(steps(&a, &moved, &c), [put("c", on("b"), "b1")]);
        assert_eq!(steps(&a, &moved, &open(on("b"), "b2", "c2")), []);

        // Never while a thread at either end is working.
        let busy = |work: &OpenPart| OpenPart { busy: true, ..work.clone() };
        assert_eq!(steps(&busy(&a), &b, &c), []);
        assert_eq!(steps(&a, &busy(&b), &c), []);
        assert_eq!(steps(&busy(&a), &moved, &c), []);
    }

    #[test]
    fn after_a_merge_the_next_part_is_retargeted_moved_checked_and_merged() {
        let steps = |b: &OpenPart| {
            let c = Progress::Open(open(on("b"), "b1", "c1"));
            next_steps(&chain(Progress::Merged, Progress::Open(b.clone()), c))
        };
        let mut b = open(on("a"), "a1", "b1");
        assert_eq!(steps(&b), [Step::Retarget { part: "b".into(), to: Base::Main }]);
        // It passed its checks, but on the old base.
        pr(&mut b).target = Base::Main;
        assert_eq!(steps(&b), [put("b", Base::Main, "a1")]);
        b = open(Base::Main, "m2", "b2");
        pr(&mut b).checks = Checks::Pending;
        assert_eq!(steps(&b), [put("c", on("b"), "b1")]);
        pr(&mut b).checks = Checks::Passed;
        assert_eq!(steps(&b), [merge("b", "b2"), put("c", on("b"), "b1")]);
    }

    #[test]
    fn a_part_never_merges_into_another_parts_branch() {
        let a = Progress::Open(open(Base::Main, "m1", "a1"));
        let b = open(on("a"), "a1", "b1");
        let parts = chain(a.clone(), Progress::Open(b.clone()), Progress::Merged);
        assert_eq!(next_steps(&parts), [merge("a", "a1")]);
        // One opened against main by mistake is pointed at the part below it.
        let mut wrong = b;
        pr(&mut wrong).target = Base::Main;
        assert_eq!(
            next_steps(&chain(a, Progress::Open(wrong), Progress::Merged)),
            [merge("a", "a1"), Step::Retarget { part: "b".into(), to: on("a") }]
        );
    }

    #[test]
    fn independent_parts_merge_one_at_a_time_when_nothing_is_in_the_way() {
        let ready = open(Base::Main, "m1", "h1");
        let first = |change: fn(&mut OpenPart)| {
            let mut a = ready.clone();
            change(&mut a);
            next_steps(&[
                part("a", None, Progress::Open(a)),
                part("b", None, Progress::Open(ready.clone())),
            ])
        };
        assert_eq!(first(|_| {}), [merge("a", "h1")]);
        for blocked in [
            (|a| a.busy = true) as fn(&mut OpenPart),
            |a| a.stuck = true,
            |a| a.pull_request = None,
            |a| pr(a).closed = true,
            |a| pr(a).conflicts = true,
            |a| pr(a).checks = Checks::Pending,
            |a| pr(a).checks = Checks::Failed,
        ] {
            assert_eq!(first(blocked), [merge("b", "h1")]);
        }
    }

    #[test]
    fn a_stuck_part_holds_only_what_builds_on_it() {
        for stop in [(|a| a.stuck = true) as fn(&mut OpenPart), |a| pr(a).closed = true] {
            let mut a = open(Base::Main, "m1", "a2");
            stop(&mut a);
            let b = Progress::Open(open(on("a"), "a1", "b1"));
            let mut parts = chain(Progress::Open(a), b, Progress::NotStarted);
            parts.push(part("d", None, Progress::NotStarted));
            assert_eq!(next_steps(&parts), [start("d", Base::Main)]);
            assert_eq!(
                part_states(&parts),
                [PartState::Stuck, PartState::Waiting, PartState::Waiting, PartState::Waiting]
            );
        }
    }

    #[test]
    fn a_part_is_ready_once_its_own_work_is_done() {
        let state = |change: fn(&mut OpenPart)| {
            let mut a = open(Base::Main, "m1", "a1");
            change(&mut a);
            part_states(&[part("a", None, Progress::Open(a))])[0]
        };
        assert_eq!(state(|_| {}), PartState::Ready);
        assert_eq!(state(|a| pr(a).checks = Checks::Pending), PartState::Ready);
        assert_eq!(state(|a| pr(a).checks = Checks::Failed), PartState::Working);
        assert_eq!(state(|a| pr(a).conflicts = true), PartState::Working);
        assert_eq!(state(|a| a.busy = true), PartState::Working);
        assert_eq!(state(|a| a.pull_request = None), PartState::Working);
        assert_eq!(part_states(&[part("a", None, Progress::Merged)]), [PartState::Merged]);
    }
}
