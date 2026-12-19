//! Chat follow-up delivery: where a message sent to a chat goes, and which
//! buffered message a finished turn starts next.
//!
//! `route_follow_up` is the decision `ProcessMessageDeliveryService` makes for
//! every `ChatService.SendMessage` to an existing chat: steer it into the
//! running turn, buffer it until the turn ends, or start a new turn. The
//! N-API layer passes the facts the service reads (task and process status,
//! compaction, the message's options) as booleans.
//!
//! `next_to_drain` is the choice the queue bridge makes when a turn ends: the
//! first buffered message that is not obsolete runs next, and the obsolete
//! ones before it are dropped.
//!
//! Proved for every input:
//! - A new turn never starts while one is running or queued for the chat,
//!   while the process is still live without a task, or while a compaction is
//!   pending (at most one turn per chat).
//! - A message is steered only into a running turn, never across a mode
//!   change or into a browser demo.
//! - A server review never jumps ahead of an open question or buffered
//!   messages.
//! - Buffered messages drain in order: the one started is the first that is
//!   not obsolete, every message before it is obsolete, and a cancelled chat
//!   drains nothing.

use vstd::prelude::*;

verus! {

/// What `ProcessMessageDeliveryService.deliverAdmitted` knows when a
/// follow-up arrives.
pub struct FollowUpFacts {
    /// The server runs a task queue (`bridge.enqueue`); without one the
    /// message executes directly.
    pub has_queue: bool,
    /// A compaction is queued or running for the chat.
    pub compaction_pending: bool,
    /// The queue holds a task for the chat.
    pub task_exists: bool,
    /// That task is running.
    pub task_running: bool,
    /// That task is queued.
    pub task_queued: bool,
    /// No task, but the process status is queued, running, cancelling or created.
    pub process_live: bool,
    /// The message switches the chat to another mode.
    pub changes_mode: bool,
    pub browser_demo: bool,
    /// The provider can take a message into a running turn (`bridge.steerProcess`).
    pub can_steer: bool,
    /// Delivery mode `immediate` (steer).
    pub immediate: bool,
    /// A queued message that may still go in now: no review receipt, images,
    /// attachments, skills, resume session, priority or barrier, the same
    /// provider, and the agent is idle except for background tasks.
    pub plain_while_idle: bool,
    /// A server-owned review or PR repair message (has a receipt id).
    pub review: bool,
    /// The chat has an open ask_user question or buffered messages.
    pub waiting_input: bool,
}

pub enum Route {
    /// No queue: run the follow-up directly.
    Direct,
    /// Keep it as a pending message until the running turn ends.
    Buffer,
    /// Send it into the running turn.
    Steer,
    /// Start a new turn now.
    Enqueue,
}

pub open spec fn turn_live(f: FollowUpFacts) -> bool {
    (f.task_exists && (f.task_running || f.task_queued)) || (!f.task_exists && f.process_live)
}

pub open spec fn steerable(f: FollowUpFacts) -> bool {
    f.task_running && !f.changes_mode && !f.browser_demo && f.can_steer && (f.immediate || f.plain_while_idle)
}

/// Where a follow-up goes.
pub fn route_follow_up(f: &FollowUpFacts) -> (r: Route)
    requires
        f.task_running ==> f.task_exists,
        f.task_queued ==> f.task_exists,
    ensures
        !f.has_queue ==> r == Route::Direct,
        f.has_queue ==> r != Route::Direct,
        // at most one turn per chat
        r == Route::Enqueue ==> !turn_live(*f) && !f.compaction_pending,
        // nothing overtakes a pending compaction
        f.has_queue && f.compaction_pending ==> r == Route::Buffer,
        // steering only joins a running turn in the same mode
        r == Route::Steer ==> f.task_running && !f.changes_mode && !f.browser_demo && f.can_steer,
        // a review waits behind an open question or buffered messages
        f.review && f.waiting_input ==> r != Route::Enqueue,
        // a live turn the message can't join keeps it buffered
        f.has_queue && !f.compaction_pending && turn_live(*f) && !steerable(*f) ==> r == Route::Buffer,
        // with nothing live, a message starts a turn
        f.has_queue && !f.compaction_pending && !turn_live(*f) && !(f.review && f.waiting_input) ==> r == Route::Enqueue,
{
    if !f.has_queue {
        Route::Direct
    } else if f.compaction_pending {
        Route::Buffer
    } else if f.task_running && !f.changes_mode && !f.browser_demo && f.can_steer && (f.immediate || f.plain_while_idle) {
        Route::Steer
    } else if (f.task_exists && (f.task_running || f.task_queued)) || (f.review && f.waiting_input)
        || (!f.task_exists && f.process_live) {
        Route::Buffer
    } else {
        Route::Enqueue
    }
}

/// Which buffered message a finished turn starts: the index of the first one
/// that is not obsolete (every earlier one is dropped), or none.
pub fn next_to_drain(obsolete: &Vec<bool>, cancelled: bool) -> (r: Option<usize>)
    ensures
        cancelled ==> r.is_none(),
        r.is_some() ==> {
            let i = r.unwrap() as int;
            &&& 0 <= i < obsolete.len()
            &&& !obsolete@[i]
            &&& forall|j: int| 0 <= j < i ==> obsolete@[j]
        },
        r.is_none() && !cancelled ==> forall|j: int| 0 <= j < obsolete.len() ==> obsolete@[j],
{
    if cancelled {
        return None;
    }
    let mut i: usize = 0;
    while i < obsolete.len()
        invariant
            !cancelled,
            i <= obsolete.len(),
            forall|j: int| 0 <= j < i ==> obsolete@[j],
        decreases obsolete.len() - i,
    {
        if !obsolete[i] {
            return Some(i);
        }
        i += 1;
    }
    None
}

} // verus!

#[cfg(test)]
mod tests {
    use super::*;

    fn facts() -> FollowUpFacts {
        FollowUpFacts {
            has_queue: true,
            compaction_pending: false,
            task_exists: false,
            task_running: false,
            task_queued: false,
            process_live: false,
            changes_mode: false,
            browser_demo: false,
            can_steer: true,
            immediate: false,
            plain_while_idle: false,
            review: false,
            waiting_input: false,
        }
    }

    #[test]
    fn routes_follow_ups() {
        assert!(matches!(route_follow_up(&facts()), Route::Enqueue));
        assert!(matches!(
            route_follow_up(&FollowUpFacts { has_queue: false, ..facts() }),
            Route::Direct
        ));
        let running = FollowUpFacts { task_exists: true, task_running: true, ..facts() };
        assert!(matches!(route_follow_up(&running), Route::Buffer));
        assert!(matches!(
            route_follow_up(&FollowUpFacts { immediate: true, ..running }),
            Route::Steer
        ));
        assert!(matches!(
            route_follow_up(&FollowUpFacts { immediate: true, changes_mode: true, ..running }),
            Route::Buffer
        ));
        assert!(matches!(
            route_follow_up(&FollowUpFacts { compaction_pending: true, ..facts() }),
            Route::Buffer
        ));
        assert!(matches!(
            route_follow_up(&FollowUpFacts { review: true, waiting_input: true, ..facts() }),
            Route::Buffer
        ));
        assert!(matches!(
            route_follow_up(&FollowUpFacts { process_live: true, ..facts() }),
            Route::Buffer
        ));
    }

    #[test]
    fn drains_the_first_live_message() {
        assert_eq!(next_to_drain(&vec![true, false, false], false), Some(1));
        assert_eq!(next_to_drain(&vec![true, true], false), None);
        assert_eq!(next_to_drain(&vec![false], true), None);
        assert_eq!(next_to_drain(&vec![], false), None);
    }
}
