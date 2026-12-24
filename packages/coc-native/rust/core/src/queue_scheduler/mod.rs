//! The task queue's scheduling decisions: where a task is inserted, which
//! queued item runs next, which same-conversation task a new one waits for,
//! when a cooldown between tasks elapses, which gated chain is promoted when a
//! repository gate is released, and which timed pauses and freezes expired.
//!
//! Pure functions over the fields of each queue item. forge's
//! `TaskQueueManager` reaches them through [`TaskQueueState`]'s stored queue
//! order, which it keeps in sync with the task objects it owns, and applies
//! the answer. Pinned to the TypeScript it replaced by
//! `tests/fixtures/queue_scheduler/golden.json`.
//!
//! [`TaskQueueState`]: crate::queue_state::TaskQueueState
//!
//! Numbers follow JavaScript: an unknown priority or a missing `createdAt` is
//! `NaN`, and every comparison with `NaN` is false, as in the old
//! `comparePriority(a, b) < 0`.
//!
//! Which item runs next and which task a new one waits for are decided by the
//! Verus-proved `coc_api_core::queue_pick`, insertion points by
//! `coc_api_core::queue_insert`, cooldowns and timed pauses and
//! freezes by `coc_api_core::queue_timers`; this module only turns the items'
//! strings into its facts and keys.

use std::collections::{HashMap, HashSet};

use coc_api_core::queue_insert;
use coc_api_core::queue_pick::{self, ChainLink, PickFacts};
use coc_api_core::queue_timers::{self, FreezeFacts};

/// One queue item, as the manager projects it. A pause marker carries only
/// `marker` and `id`.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct QueueEntry {
    /// A pause marker rather than a task.
    pub marker: bool,
    pub id: String,
    /// `high`, `normal` or `low`; anything else ranks as `NaN`.
    pub priority: Option<String>,
    /// Epoch ms; `None` is `NaN`.
    pub created_at: Option<f64>,
    /// `task.processId` when it is a non-empty string.
    pub process_id: Option<String>,
    /// The conversation this task executes in: `processId ??
    /// payload.processId ?? (chat ? 'queue_' + id : undefined)`, when a string.
    pub owner_process_id: Option<String>,
    /// `config.processPredecessorId`.
    pub predecessor_id: Option<String>,
    /// The status of the task `predecessor_id` names, when it is non-empty
    /// and the manager holds such a task.
    pub predecessor_status: Option<String>,
    pub frozen: bool,
    /// Epoch ms when a timed freeze ends.
    pub frozen_until: Option<f64>,
    /// Admitted past a paused autopilot.
    pub admitted: bool,
    /// The manager's `isExclusive` answer; `None` when it has no classifier.
    pub exclusive: Option<bool>,
    /// The repository a gate applies to (`getTaskRepoId(task) ?? task.repoId`)
    /// when non-empty.
    pub repo_id: Option<String>,
    /// The injected `getTaskRepoId(task)` when non-empty: the key a repository
    /// pause applies to. The manager may omit it while no repository is paused.
    pub paused_repo_id: Option<String>,
    /// `config.prGate.chainId`.
    pub chain_id: Option<String>,
    /// `continuationOfSessionId` when non-empty.
    pub continuation_of: Option<String>,
    /// `config.respectQueueBarriers`.
    pub respect_barriers: bool,
}

/// What a queue-wide or autopilot cooldown holds.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum DelayScope {
    All,
    Autopilot,
}

impl DelayScope {
    pub fn from_name(name: &str) -> Option<Self> {
        match name {
            "all" => Some(Self::All),
            "autopilot" => Some(Self::Autopilot),
            _ => None,
        }
    }
}

/// A configured cooldown and the end of the last task that started its clock.
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct TaskDelay {
    pub minutes: Option<f64>,
    pub last_end_at: Option<f64>,
}

/// Peek holds back cooldowns and paused autopilot work; dequeue does not.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PickMode {
    Peek,
    Dequeue,
}

/// Everything besides the queue that decides whether an item may start.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct PickContext {
    /// Conversations a running task or an unsettled execution still owns.
    pub busy_process_ids: Vec<String>,
    pub paused_repos: Vec<String>,
    /// Active implement-plan gates, `(repoId, chainId)`.
    pub repo_gates: Vec<(String, String)>,
    pub autopilot_paused: bool,
    pub all_delay: TaskDelay,
    pub autopilot_delay: TaskDelay,
    pub now: f64,
}

fn priority_value(priority: Option<&str>) -> f64 {
    match priority {
        Some("high") => 3.0,
        Some("normal") => 2.0,
        Some("low") => 1.0,
        _ => f64::NAN,
    }
}

/// `comparePriority(a, b) < 0`: `a` runs strictly before `b`.
fn runs_before(a: &QueueEntry, b: &QueueEntry) -> bool {
    let diff = priority_value(b.priority.as_deref()) - priority_value(a.priority.as_deref());
    if diff != 0.0 {
        // NaN lands here too, and `NaN < 0` is false.
        return diff < 0.0;
    }
    a.created_at.unwrap_or(f64::NAN) - b.created_at.unwrap_or(f64::NAN) < 0.0
}

/// Insertion index by priority: before the first task that `task` runs
/// strictly before. Markers are transparent, except that a task respecting
/// queue barriers never goes ahead of the last marker.
pub fn priority_insert_index(queue: &[QueueEntry], task: &QueueEntry) -> usize {
    let (markers, before) = insert_facts(queue, task);
    queue_insert::priority_insert(&markers, &before, task.respect_barriers)
}

/// Per entry: is it a pause marker, and does `task` run strictly before it.
fn insert_facts(queue: &[QueueEntry], task: &QueueEntry) -> (Vec<bool>, Vec<bool>) {
    queue.iter().map(|item| (item.marker, !item.marker && runs_before(task, item))).unzip()
}

/// Insertion index for a newly admitted (or requeued-from-history) task.
///
/// 1. A task respecting queue barriers uses priority order.
/// 2. A session continuation goes before the first unfrozen exclusive task of
///    another session, so a session's chain is not interrupted.
/// 3. A non-exclusive task goes before the first exclusive one, so it is not
///    stuck behind the exclusive backlog.
/// 4. Everything else uses priority order.
pub fn admission_insert_index(queue: &[QueueEntry], task: &QueueEntry) -> usize {
    let (markers, before) = insert_facts(queue, task);
    let (rule_applies, rule): (bool, Vec<bool>) =
        if let Some(session) = task.continuation_of.as_deref() {
            (
                true,
                queue
                    .iter()
                    .map(|item| {
                        !item.marker
                            && !item.frozen
                            && item.exclusive != Some(false)
                            && item.continuation_of.as_deref() != Some(session)
                    })
                    .collect(),
            )
        } else if task.exclusive == Some(false) {
            (true, queue.iter().map(|item| !item.marker && item.exclusive == Some(true)).collect())
        } else {
            (false, vec![false; queue.len()])
        };
    queue_insert::admission_insert(&markers, &before, task.respect_barriers, rule_applies, &rule)
}

/// When a scope's cooldown elapses, or `None` when nothing is held back: no
/// cooldown configured, no task ended yet, no queued task in scope, or the
/// deadline already passed. The deadline counts from the last task end, so
/// idle time counts toward the wait.
pub fn task_delay_until(
    queue: &[QueueEntry],
    scope: DelayScope,
    delay: TaskDelay,
    now: f64,
) -> Option<f64> {
    let (minutes, last_end) = (delay.minutes?, delay.last_end_at?);
    let now = whole_ms(now)?;
    let in_scope = queue
        .iter()
        .any(|item| !item.marker && (scope == DelayScope::All || item.exclusive == Some(true)));
    queue_timers::cooldown_until(in_scope, whole_ms(minutes * 60_000.0), whole_ms(last_end), now)
        .map(|t| t as f64)
}

/// A JavaScript time or duration as whole milliseconds for the proved clock
/// rules: `None` unless it is a finite, non-negative safe integer range number
/// (a fraction rounds up). `None` holds nothing back and never expires, as a
/// `NaN` did in the TypeScript.
fn whole_ms(t: f64) -> Option<u64> {
    (t.is_finite() && (0.0..=9_007_199_254_740_992.0).contains(&t)).then(|| t.ceil() as u64)
}

fn is_gated_out(task: &QueueEntry, gates: &[(String, String)]) -> bool {
    let Some(repo) = task.repo_id.as_deref() else {
        return false;
    };
    gates
        .iter()
        .find(|(gate_repo, _)| gate_repo == repo)
        .is_some_and(|(_, chain)| task.chain_id.as_deref() != Some(chain.as_str()))
}

/// The index of the item that runs next, or `None`. A pause marker is always
/// eligible once reached. A task is skipped while its conversation is busy,
/// its same-conversation predecessor is still queued or running, it is
/// frozen, another chain holds its repository's gate, or its repository is
/// paused. Peek also holds everything during a queue-wide cooldown and holds
/// exclusive work while autopilot is paused (unless admitted) or cooling down.
pub fn pick_next(queue: &[QueueEntry], ctx: &PickContext, mode: PickMode) -> Option<usize> {
    let peek = mode == PickMode::Peek;
    let all_cooling =
        peek && task_delay_until(queue, DelayScope::All, ctx.all_delay, ctx.now).is_some();
    let autopilot_cooling = peek
        && !all_cooling
        && task_delay_until(queue, DelayScope::Autopilot, ctx.autopilot_delay, ctx.now).is_some();
    let facts: Vec<PickFacts> = queue
        .iter()
        .map(|item| PickFacts {
            marker: item.marker,
            busy: item
                .process_id
                .as_deref()
                .is_some_and(|process| ctx.busy_process_ids.iter().any(|busy| busy == process)),
            predecessor_live: matches!(
                item.predecessor_status.as_deref(),
                Some("queued" | "running")
            ),
            frozen: item.frozen,
            gated_out: is_gated_out(item, &ctx.repo_gates),
            repo_paused: item
                .paused_repo_id
                .as_deref()
                .is_some_and(|repo| ctx.paused_repos.iter().any(|paused| paused == repo)),
            exclusive: item.exclusive == Some(true),
            admitted: item.admitted,
        })
        .collect();
    queue_pick::pick_next(&facts, peek, all_cooling, ctx.autopilot_paused, autopilot_cooling)
}

/// Which same-conversation task a newly admitted one waits for.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct AdmissionPlan {
    /// Whether `config.processPredecessorId` is written; when it is,
    /// `predecessor_id` is the value (`None` writes `undefined`).
    pub set_predecessor: bool,
    pub predecessor_id: Option<String>,
    /// Queued tasks (indexes into the queue) that now wait for the new task.
    pub heads: Vec<usize>,
}

/// Plan the dependency links for a task joining conversation `process_id`.
///
/// Normally the new task waits for the last task of that conversation in
/// admission order (the one no other task waits for), unless its config
/// already names a predecessor. A task that comes back under its own id
/// (`task_id`) never waits for those that wait for it. With `before_queued`, the new task instead
/// jumps ahead: it waits only for the conversation's running task, and the
/// conversation's queued chain heads wait for it.
pub fn plan_process_admission(
    queue: &[QueueEntry],
    running: &[QueueEntry],
    process_id: &str,
    has_predecessor_key: bool,
    before_queued: bool,
    task_id: &str,
) -> AdmissionPlan {
    let same = |entry: &QueueEntry| entry.owner_process_id.as_deref() == Some(process_id);
    if process_id.is_empty() {
        return AdmissionPlan::default();
    }
    if before_queued {
        let queued: Vec<usize> =
            (0..queue.len()).filter(|&i| !queue[i].marker && same(&queue[i])).collect();
        let queued_ids: Vec<&str> = queued.iter().map(|&i| queue[i].id.as_str()).collect();
        let heads = queued
            .iter()
            .copied()
            .filter(|&i| !queued_ids.contains(&queue[i].predecessor_id.as_deref().unwrap_or("")))
            .collect();
        return AdmissionPlan {
            set_predecessor: true,
            predecessor_id: running.iter().find(|r| same(r)).map(|r| r.id.clone()),
            heads,
        };
    }
    if has_predecessor_key {
        return AdmissionPlan::default();
    }
    let mut predecessors: Vec<&QueueEntry> = running
        .iter()
        .chain(queue.iter().filter(|item| !item.marker))
        .filter(|entry| same(entry))
        .collect();
    let mut followers = HashSet::from([task_id]);
    while let Some(next) = predecessors.iter().find(|entry| {
        !followers.contains(entry.id.as_str())
            && entry.predecessor_id.as_deref().is_some_and(|id| followers.contains(id))
    }) {
        followers.insert(&next.id);
    }
    predecessors.retain(|entry| !followers.contains(entry.id.as_str()));
    // Ids become numeric keys (one per distinct id) for the proved chain tail.
    let mut keys: HashMap<&str, u64> = HashMap::new();
    for id in predecessors
        .iter()
        .flat_map(|p| std::iter::once(p.id.as_str()).chain(p.predecessor_id.as_deref()))
    {
        let next = keys.len() as u64;
        keys.entry(id).or_insert(next);
    }
    let links: Vec<ChainLink> = predecessors
        .iter()
        .map(|p| ChainLink {
            key: keys[p.id.as_str()],
            predecessor: p.predecessor_id.as_deref().map(|id| keys[id]),
        })
        .collect();
    match queue_pick::chain_tail(&links).map(|i| predecessors[i]) {
        Some(last) => AdmissionPlan {
            set_predecessor: true,
            predecessor_id: Some(last.id.clone()),
            heads: Vec::new(),
        },
        None => AdmissionPlan::default(),
    }
}

/// After a repository's gate is released, the first queued task of that
/// repository belonging to another chain, whose chain takes the gate.
pub fn gate_successor(queue: &[QueueEntry], repo_id: &str, released_chain: &str) -> Option<usize> {
    queue.iter().position(|item| {
        !item.marker
            && item.repo_id.as_deref() == Some(repo_id)
            && item.chain_id.as_deref().is_some_and(|chain| chain != released_chain)
    })
}

/// Timed pause deadlines, `None` for a manual pause or no pause.
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct TimedPauses {
    pub paused: bool,
    pub paused_until: Option<f64>,
    pub autopilot_paused: bool,
    pub autopilot_paused_until: Option<f64>,
}

/// What expired by `now`.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct ExpirySweep {
    pub resume: bool,
    pub resume_autopilot: bool,
    /// Frozen tasks (queue indexes) whose timed freeze ended; they keep their
    /// position.
    pub unfreeze: Vec<usize>,
}

/// The lazy sweep of wall-clock deadlines: timed queue and autopilot pauses,
/// then timed freezes. Applied in that order.
pub fn sweep_expiries(queue: &[QueueEntry], pauses: TimedPauses, now: f64) -> ExpirySweep {
    // A `now` that is not a time expires nothing.
    let Some(now) = whole_ms(now) else {
        return ExpirySweep::default();
    };
    // A deadline that is not a time never expires.
    let until = |t: Option<f64>| t.and_then(whole_ms);
    let entries: Vec<FreezeFacts> = queue
        .iter()
        .map(|item| FreezeFacts {
            marker: item.marker,
            frozen: item.frozen,
            until: until(item.frozen_until),
        })
        .collect();
    let sweep = queue_timers::sweep(
        pauses.paused,
        until(pauses.paused_until),
        pauses.autopilot_paused,
        until(pauses.autopilot_paused_until),
        &entries,
        now,
    );
    ExpirySweep {
        resume: sweep.resume,
        resume_autopilot: sweep.resume_autopilot,
        unfreeze: sweep.unfreeze,
    }
}
