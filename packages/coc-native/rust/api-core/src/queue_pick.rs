//! Which queued task runs next, and which task a newly admitted one waits for.
//!
//! coc-native's queue scheduler (`core/src/queue_scheduler`) turns each queue
//! entry into [`PickFacts`] (the string comparisons: busy conversations,
//! repository gates, paused repositories) and asks [`pick_next`] for the
//! index. Admission turns a conversation's running and queued tasks into
//! [`ChainLink`]s keyed by number and asks [`chain_tail`] which one the new
//! task waits for.
//!
//! Proved for every input:
//! - `pick_next` picks the first eligible entry, and only an eligible one: a
//!   pause marker always is; a task never is while its conversation is busy,
//!   its predecessor is still queued or running, it is frozen, another chain
//!   holds its repository's gate, or its repository is paused. Peeking picks
//!   nothing during a queue-wide cooldown, and never exclusive work while
//!   autopilot cools down, or is paused and the task was not admitted.
//!   Nothing is picked only when no entry is eligible.
//! - `chain_tail` gives the last task no other task in the conversation waits
//!   for, so a conversation's tasks form one chain: every later task is
//!   already some task's predecessor, and when it gives none, every task is.

use vstd::prelude::*;

verus! {

pub struct PickFacts {
    /// A pause marker rather than a task.
    pub marker: bool,
    /// The task's conversation runs another task.
    pub busy: bool,
    /// The task's same-conversation predecessor is still queued or running.
    pub predecessor_live: bool,
    pub frozen: bool,
    /// Another chain holds the gate of the task's repository.
    pub gated_out: bool,
    /// The task's repository is paused.
    pub repo_paused: bool,
    /// Exclusive (autopilot) work.
    pub exclusive: bool,
    /// Admitted past a paused autopilot.
    pub admitted: bool,
}

pub open spec fn eligible(f: PickFacts, peek: bool, autopilot_paused: bool, autopilot_cooling: bool) -> bool {
    f.marker || (!f.busy && !f.predecessor_live && !f.frozen && !f.gated_out && !f.repo_paused && !(peek
        && f.exclusive && ((autopilot_paused && !f.admitted) || autopilot_cooling)))
}

pub fn is_eligible(f: &PickFacts, peek: bool, autopilot_paused: bool, autopilot_cooling: bool) -> (r: bool)
    ensures
        r == eligible(*f, peek, autopilot_paused, autopilot_cooling),
{
    if f.marker {
        return true;
    }
    if f.busy || f.predecessor_live || f.frozen || f.gated_out || f.repo_paused {
        return false;
    }
    !(peek && f.exclusive && ((autopilot_paused && !f.admitted) || autopilot_cooling))
}

/// The index of the entry that runs next. `all_cooling` and
/// `autopilot_cooling` only count when peeking (the caller passes them so).
pub fn pick_next(
    items: &Vec<PickFacts>,
    peek: bool,
    all_cooling: bool,
    autopilot_paused: bool,
    autopilot_cooling: bool,
) -> (r: Option<usize>)
    ensures
        (peek && all_cooling) ==> r.is_none(),
        r.is_some() ==> r.unwrap() < items.len() && eligible(items@[r.unwrap() as int], peek, autopilot_paused, autopilot_cooling),
        r.is_some() ==> forall|j: int| 0 <= j < r.unwrap() ==> !#[trigger] eligible(items@[j], peek, autopilot_paused, autopilot_cooling),
        (r.is_none() && !(peek && all_cooling)) ==> forall|j: int| 0 <= j < items.len() ==> !#[trigger] eligible(items@[j], peek, autopilot_paused, autopilot_cooling),
{
    if peek && all_cooling {
        return None;
    }
    let mut i: usize = 0;
    while i < items.len()
        invariant
            i <= items.len(),
            !(peek && all_cooling),
            forall|j: int| 0 <= j < i ==> !#[trigger] eligible(items@[j], peek, autopilot_paused, autopilot_cooling),
        decreases items.len() - i,
    {
        if is_eligible(&items[i], peek, autopilot_paused, autopilot_cooling) {
            return Some(i);
        }
        i += 1;
    }
    None
}

/// One task of a conversation: its key and the key of the task it waits for.
pub struct ChainLink {
    pub key: u64,
    pub predecessor: Option<u64>,
}

/// Some link waits for `key`.
pub open spec fn referenced(links: Seq<ChainLink>, key: u64) -> bool {
    exists|j: int| 0 <= j < links.len() && #[trigger] links[j].predecessor == Some(key)
}

fn is_referenced(links: &Vec<ChainLink>, key: u64) -> (r: bool)
    ensures
        r == referenced(links@, key),
{
    let mut j: usize = 0;
    while j < links.len()
        invariant
            j <= links.len(),
            forall|k: int| 0 <= k < j ==> #[trigger] links@[k].predecessor != Some(key),
        decreases links.len() - j,
    {
        if let Some(p) = links[j].predecessor {
            if p == key {
                assert(links@[j as int].predecessor == Some(key));
                return true;
            }
        }
        j += 1;
    }
    false
}

/// The index of the conversation's last task (in running-then-queued order)
/// that no task waits for: the one a newly admitted task waits for.
pub fn chain_tail(links: &Vec<ChainLink>) -> (r: Option<usize>)
    ensures
        r.is_some() ==> r.unwrap() < links.len() && !referenced(links@, links@[r.unwrap() as int].key),
        r.is_some() ==> forall|j: int| r.unwrap() < j < links.len() ==> referenced(links@, #[trigger] links@[j].key),
        r.is_none() ==> forall|j: int| 0 <= j < links.len() ==> referenced(links@, #[trigger] links@[j].key),
{
    let mut i: usize = links.len();
    while i > 0
        invariant
            i <= links.len(),
            forall|j: int| i <= j < links.len() ==> referenced(links@, #[trigger] links@[j].key),
        decreases i,
    {
        i -= 1;
        if !is_referenced(links, links[i].key) {
            return Some(i);
        }
    }
    None
}

} // verus!

#[cfg(test)]
mod tests {
    use super::*;

    fn task() -> PickFacts {
        PickFacts {
            marker: false,
            busy: false,
            predecessor_live: false,
            frozen: false,
            gated_out: false,
            repo_paused: false,
            exclusive: false,
            admitted: false,
        }
    }

    #[test]
    fn picks_the_first_eligible() {
        let items = vec![
            PickFacts { busy: true, ..task() },
            PickFacts { exclusive: true, ..task() },
            task(),
        ];
        assert_eq!(pick_next(&items, true, false, true, false), Some(2));
        assert_eq!(pick_next(&items, false, false, true, false), Some(1));
        assert_eq!(pick_next(&items, true, true, false, false), None);
        let marker = vec![PickFacts { marker: true, frozen: true, ..task() }];
        assert_eq!(pick_next(&marker, true, false, false, false), Some(0));
        assert_eq!(
            pick_next(&vec![PickFacts { repo_paused: true, ..task() }], false, false, false, false),
            None
        );
    }

    #[test]
    fn chain_tail_is_the_unreferenced_last() {
        let l = |key, predecessor| ChainLink { key, predecessor };
        assert_eq!(chain_tail(&vec![l(1, None), l(2, Some(1)), l(3, Some(2))]), Some(2));
        assert_eq!(
            chain_tail(&vec![l(1, None), l(2, Some(1)), l(3, None), l(4, Some(3))]),
            Some(3)
        );
        assert_eq!(chain_tail(&vec![l(1, Some(2)), l(2, Some(1))]), None);
        assert_eq!(chain_tail(&vec![]), None);
    }
}
