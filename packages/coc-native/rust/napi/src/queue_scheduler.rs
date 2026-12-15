//! The queue item shape the task queue's decisions read, as it crosses
//! N-API. forge's `TaskQueueManager` stores items in its
//! `NativeTaskQueueStateHandle` (`queue_state.rs`), whose decisions scan the
//! stored order; nothing takes a caller's projection of the queue.

use coc_native_core::queue_scheduler::QueueEntry;
use napi::{Error, Status};
use napi_derive::napi;

/// One queue item. A pause marker sets only `marker` and `id`.
#[napi(object)]
pub struct QueueSchedulerEntry {
    pub marker: Option<bool>,
    pub id: String,
    /// `high`, `normal` or `low`; anything else, or none, ranks as `NaN`.
    pub priority: Option<String>,
    /// Epoch ms; absent is `NaN`.
    pub created_at: Option<f64>,
    /// `task.processId` when a non-empty string.
    pub process_id: Option<String>,
    /// The conversation the task executes in (`processId ?? payload.processId
    /// ?? 'queue_' + id` for chat), when a string.
    pub owner_process_id: Option<String>,
    /// `config.processPredecessorId`; the stored order derives its status.
    pub predecessor_id: Option<String>,
    pub frozen: Option<bool>,
    pub frozen_until: Option<f64>,
    pub admitted: Option<bool>,
    /// The manager's `isExclusive` answer; absent without a classifier.
    pub exclusive: Option<bool>,
    /// `getTaskRepoId(task) ?? task.repoId`, when non-empty.
    pub repo_id: Option<String>,
    /// `getTaskRepoId(task)`, when non-empty: what a repository pause matches.
    pub paused_repo_id: Option<String>,
    /// `config.prGate.chainId`.
    pub chain_id: Option<String>,
    /// `continuationOfSessionId`, when non-empty.
    pub continuation_of: Option<String>,
    /// `config.respectQueueBarriers`.
    pub respect_barriers: Option<bool>,
}

pub(crate) fn entry(e: QueueSchedulerEntry) -> QueueEntry {
    QueueEntry {
        marker: e.marker.unwrap_or(false),
        id: e.id,
        priority: e.priority,
        created_at: e.created_at,
        process_id: e.process_id,
        owner_process_id: e.owner_process_id,
        predecessor_id: e.predecessor_id,
        predecessor_status: None,
        frozen: e.frozen.unwrap_or(false),
        frozen_until: e.frozen_until,
        admitted: e.admitted.unwrap_or(false),
        exclusive: e.exclusive,
        repo_id: e.repo_id,
        paused_repo_id: e.paused_repo_id,
        chain_id: e.chain_id,
        continuation_of: e.continuation_of,
        respect_barriers: e.respect_barriers.unwrap_or(false),
    }
}

/// An entry as the manager projects it: a marker carries only `marker` and
/// `id`, a task its flags and the fields it has.
pub(crate) fn dto(e: &QueueEntry) -> QueueSchedulerEntry {
    let flag = |v: bool| (!e.marker).then_some(v);
    QueueSchedulerEntry {
        marker: e.marker.then_some(true),
        id: e.id.clone(),
        priority: e.priority.clone(),
        created_at: e.created_at,
        process_id: e.process_id.clone(),
        owner_process_id: e.owner_process_id.clone(),
        predecessor_id: e.predecessor_id.clone(),
        frozen: flag(e.frozen),
        frozen_until: e.frozen_until,
        admitted: flag(e.admitted),
        exclusive: e.exclusive,
        repo_id: e.repo_id.clone(),
        paused_repo_id: e.paused_repo_id.clone(),
        chain_id: e.chain_id.clone(),
        continuation_of: e.continuation_of.clone(),
        respect_barriers: flag(e.respect_barriers),
    }
}

pub(crate) fn invalid(message: String) -> Error {
    Error::new(Status::InvalidArg, message)
}
