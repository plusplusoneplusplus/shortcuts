//! N-API bindings for the task queue's scheduling decisions.
//!
//! Synchronous: each decision is a scan of a queue projection the caller
//! passes, cheaper than an `AsyncTask` round trip, and the TypeScript it
//! replaced was synchronous. forge's `TaskQueueManager` makes the same
//! decisions over the order stored in its `NativeTaskQueueStateHandle`.
//! Indexes are positions in the projected queue; instants are
//! epoch-millisecond `f64`s.

use coc_native_core::queue_scheduler::{
    self as core, DelayScope, PickContext, PickMode, QueueEntry, TaskDelay, TimedPauses,
};
use napi::{Error, Result, Status};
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
    /// `config.processPredecessorId`.
    pub predecessor_id: Option<String>,
    /// Status of the task `predecessorId` names, when the manager holds it.
    pub predecessor_status: Option<String>,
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
        predecessor_status: e.predecessor_status,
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
        predecessor_status: None,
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

pub(crate) fn entries(queue: Vec<QueueSchedulerEntry>) -> Vec<QueueEntry> {
    queue.into_iter().map(entry).collect()
}

pub(crate) fn invalid(message: String) -> Error {
    Error::new(Status::InvalidArg, message)
}

/// A cooldown's configured minutes and the end of the last task in scope.
#[napi(object)]
pub struct QueueSchedulerDelay {
    pub minutes: Option<f64>,
    pub last_end_at: Option<f64>,
}

impl From<QueueSchedulerDelay> for TaskDelay {
    fn from(d: QueueSchedulerDelay) -> Self {
        TaskDelay { minutes: d.minutes, last_end_at: d.last_end_at }
    }
}

/// A repository held by an implement-plan chain.
#[napi(object)]
pub struct QueueSchedulerGate {
    pub repo_id: String,
    pub chain_id: String,
}

/// Everything besides the queue that decides whether an item may start.
#[napi(object)]
pub struct QueueSchedulerPickContext {
    /// Conversations a running task or an unsettled execution still owns.
    pub busy_process_ids: Vec<String>,
    pub paused_repos: Vec<String>,
    pub repo_gates: Vec<QueueSchedulerGate>,
    pub autopilot_paused: bool,
    pub all_delay: QueueSchedulerDelay,
    pub autopilot_delay: QueueSchedulerDelay,
    pub now: f64,
}

/// Where a task goes. `admission` routes a newly admitted task (barriers,
/// session continuations, the non-exclusive fast path); otherwise priority
/// order alone, as a re-sort or a retry uses.
#[napi]
pub fn queue_insert_index(
    queue: Vec<QueueSchedulerEntry>,
    task: QueueSchedulerEntry,
    admission: bool,
) -> u32 {
    let queue = entries(queue);
    let task = entry(task);
    let index = if admission {
        core::admission_insert_index(&queue, &task)
    } else {
        core::priority_insert_index(&queue, &task)
    };
    index as u32
}

/// The index of the item that runs next, or `null`. `mode` is `peek` (holds
/// back cooldowns and paused autopilot work) or `dequeue`.
#[napi]
pub fn queue_pick_next(
    queue: Vec<QueueSchedulerEntry>,
    ctx: QueueSchedulerPickContext,
    mode: String,
) -> Result<Option<u32>> {
    let mode = match mode.as_str() {
        "peek" => PickMode::Peek,
        "dequeue" => PickMode::Dequeue,
        other => return Err(invalid(format!("unknown pick mode '{other}'"))),
    };
    let ctx = PickContext {
        busy_process_ids: ctx.busy_process_ids,
        paused_repos: ctx.paused_repos,
        repo_gates: ctx.repo_gates.into_iter().map(|g| (g.repo_id, g.chain_id)).collect(),
        autopilot_paused: ctx.autopilot_paused,
        all_delay: ctx.all_delay.into(),
        autopilot_delay: ctx.autopilot_delay.into(),
        now: ctx.now,
    };
    Ok(core::pick_next(&entries(queue), &ctx, mode).map(|i| i as u32))
}

/// Which same-conversation task a newly admitted one waits for.
#[napi(object)]
pub struct QueueSchedulerAdmission {
    /// Whether `config.processPredecessorId` is written (to `predecessorId`,
    /// `undefined` when absent).
    pub set_predecessor: bool,
    pub predecessor_id: Option<String>,
    /// Queue indexes of tasks that now wait for the new task.
    pub heads: Vec<u32>,
}

/// Plan the dependency links of a task joining conversation `processId`.
/// `hasPredecessorKey` is whether its config already has the key;
/// `beforeQueued` inserts it ahead of the conversation's queued tasks.
#[napi]
pub fn queue_plan_process_admission(
    queue: Vec<QueueSchedulerEntry>,
    running: Vec<QueueSchedulerEntry>,
    process_id: String,
    has_predecessor_key: bool,
    before_queued: bool,
) -> QueueSchedulerAdmission {
    let plan = core::plan_process_admission(
        &entries(queue),
        &entries(running),
        &process_id,
        has_predecessor_key,
        before_queued,
    );
    QueueSchedulerAdmission {
        set_predecessor: plan.set_predecessor,
        predecessor_id: plan.predecessor_id,
        heads: plan.heads.into_iter().map(|i| i as u32).collect(),
    }
}

/// When the `scope` (`all` or `autopilot`) cooldown elapses, or `null` when
/// nothing is held back.
#[napi]
pub fn queue_task_delay_until(
    queue: Vec<QueueSchedulerEntry>,
    scope: String,
    delay: QueueSchedulerDelay,
    now: f64,
) -> Result<Option<f64>> {
    let scope = DelayScope::from_name(&scope)
        .ok_or_else(|| invalid(format!("unknown task delay scope '{scope}'")))?;
    Ok(core::task_delay_until(&entries(queue), scope, delay.into(), now))
}

/// The queue index of the task whose chain takes `repoId`'s gate after
/// `releasedChain` lets go, or `null`.
#[napi]
pub fn queue_gate_successor(
    queue: Vec<QueueSchedulerEntry>,
    repo_id: String,
    released_chain: String,
) -> Option<u32> {
    core::gate_successor(&entries(queue), &repo_id, &released_chain).map(|i| i as u32)
}

/// The queue's timed pauses.
#[napi(object)]
pub struct QueueSchedulerPauses {
    pub paused: bool,
    pub paused_until: Option<f64>,
    pub autopilot_paused: bool,
    pub autopilot_paused_until: Option<f64>,
}

/// What expired.
#[napi(object)]
pub struct QueueSchedulerSweep {
    pub resume: bool,
    pub resume_autopilot: bool,
    /// Queue indexes of tasks whose timed freeze ended.
    pub unfreeze: Vec<u32>,
}

/// Timed queue and autopilot pauses and timed freezes that expired by `now`.
#[napi]
pub fn queue_sweep_expiries(
    queue: Vec<QueueSchedulerEntry>,
    pauses: QueueSchedulerPauses,
    now: f64,
) -> QueueSchedulerSweep {
    let pauses = TimedPauses {
        paused: pauses.paused,
        paused_until: pauses.paused_until,
        autopilot_paused: pauses.autopilot_paused,
        autopilot_paused_until: pauses.autopilot_paused_until,
    };
    let sweep = core::sweep_expiries(&entries(queue), pauses, now);
    QueueSchedulerSweep {
        resume: sweep.resume,
        resume_autopilot: sweep.resume_autopilot,
        unfreeze: sweep.unfreeze.into_iter().map(|i| i as u32).collect(),
    }
}
