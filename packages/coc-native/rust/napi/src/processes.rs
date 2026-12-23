//! N-API binding for the process recovery and cleanup decisions
//! (`core::processes`): the restart intent file and run classification,
//! the auto-compact state machine, stale queue task verdicts and the
//! output / queue file cleanup. `src/processes.ts` wraps it.
//!
//! Records whose key order matters (runs, intents, metadata, auto-compact
//! state) cross as JSON text.

use std::collections::HashSet;

use coc_native_core::canvas::js;
use coc_native_core::processes::auto_compact::{
    self as ac, CheckInput, CheckOutcome, CheckTurn, SettleResult, StateWrite,
};
use coc_native_core::processes::chat_rules;
use coc_native_core::processes::output_pruner::{self, QueueCleanupError};
use coc_native_core::processes::restart_intent::{
    self as ri, EndTime, LiveTurn, RestartProcess, RestartVerdict,
};
use coc_native_core::processes::stale_tasks::{self, RunningTask, StaleVerdict};
use coc_native_core::ralph::json::Js;
use coc_native_core::transcripts::json::Json;
use napi::bindgen_prelude::AsyncTask;
use napi::{Env, Error, Result, Status, Task};
use napi_derive::napi;

fn parse(text: &str) -> Result<Json> {
    js::parse(text).ok_or_else(|| Error::new(Status::InvalidArg, "invalid JSON"))
}

fn parse_opt(text: Option<String>) -> Result<Option<Json>> {
    text.map(|t| parse(&t)).transpose()
}

fn list(text: &str) -> Result<Vec<Json>> {
    match parse(text)? {
        Json::Arr(items) => Ok(items),
        _ => Err(Error::new(Status::InvalidArg, "expected a JSON array")),
    }
}

fn pid() -> f64 {
    f64::from(std::process::id())
}

fn live_turns(text: &str) -> Result<Vec<LiveTurn>> {
    Ok(list(text)?
        .into_iter()
        .map(|t| LiveTurn {
            process_id: t.get("processId").cloned(),
            provider: t.get("provider").cloned(),
        })
        .collect())
}

// ---------------------------------------------------------------------------
// Restart intent
// ---------------------------------------------------------------------------

/// Whether `error` is a stale restart-interrupted error a completed turn drops.
#[napi]
pub fn restart_intent_is_stale_error(error: Option<String>) -> bool {
    ri::is_stale_restart_error(error.as_deref())
}

/// The runs a shutdown would cut off, as a JSON array.
#[napi]
pub fn restart_intent_collect_runs(
    running_json: String,
    history_json: String,
    now: f64,
    live_json: String,
) -> Result<String> {
    let runs = ri::collect_restart_intent_runs(
        &list(&running_json)?,
        &list(&history_json)?,
        now,
        &live_turns(&live_json)?,
    );
    Ok(Json::Arr(runs).stringify())
}

/// The unconsumed intent on disk, as JSON.
#[napi]
pub fn restart_intent_read(data_dir: String) -> Option<String> {
    ri::read_restart_intent(&data_dir).map(|i| i.stringify())
}

/// Write (merging) the intent; JSON of what was written.
#[napi]
pub fn restart_intent_write(
    data_dir: String,
    reason: String,
    runs_json: String,
    now: f64,
) -> Result<Option<String>> {
    Ok(ri::write_restart_intent(&data_dir, &reason, &list(&runs_json)?, now, pid())
        .map(|i| i.stringify()))
}

/// Collect the runs and write the intent.
#[napi]
pub fn restart_intent_record(
    data_dir: String,
    running_json: String,
    history_json: String,
    live_json: String,
    reason: String,
    now: f64,
) -> Result<Option<String>> {
    let intent = ri::record_restart_intent(
        &data_dir,
        &list(&running_json)?,
        &list(&history_json)?,
        &live_turns(&live_json)?,
        &reason,
        now,
        pid(),
    );
    Ok(intent.map(|i| i.stringify()))
}

/// Save a startup sweep's chats into the intent.
#[napi]
pub fn restart_intent_record_startup(
    data_dir: String,
    swept: Vec<String>,
    now: f64,
) -> Option<String> {
    ri::record_startup_recovery(&data_dir, &swept, now, pid()).map(|i| i.stringify())
}

/// Chats to resume, each once, in order.
#[napi]
pub fn restart_intent_merge_candidates(lists: Vec<Vec<String>>) -> Vec<String> {
    ri::merge_restart_candidates(&lists)
}

/// Remove the intent when it is still the one with `intent_id`.
#[napi]
pub fn restart_intent_clear(data_dir: String, intent_id: String) {
    ri::clear_restart_intent(&data_dir, &intent_id);
}

/// A process's `endTime`: a `Date`'s time, or a stored string.
#[napi(object)]
pub struct NativeRestartEndTime {
    pub ms: Option<f64>,
    pub text: Option<String>,
}

fn end_time(end: Option<NativeRestartEndTime>) -> EndTime {
    match end {
        Some(NativeRestartEndTime { text: Some(text), .. }) => EndTime::Text(text),
        Some(NativeRestartEndTime { ms: Some(ms), .. }) => EndTime::Date(ms),
        _ => EndTime::Missing,
    }
}

/// Whether a failed run ended because the shutdown stopped it.
#[napi]
pub fn restart_intent_failed_by_shutdown(
    end: Option<NativeRestartEndTime>,
    error: Option<String>,
    interrupted_at: Option<String>,
    requested_at: Option<String>,
) -> bool {
    ri::failed_by_shutdown(
        &end_time(end),
        error.as_deref(),
        interrupted_at.as_deref(),
        requested_at.as_deref(),
    )
}

/// What classification reads off a stored process.
#[napi(object)]
pub struct NativeRestartProcess {
    pub archived: bool,
    pub workspace_id: Option<String>,
    pub status: String,
    pub end: Option<NativeRestartEndTime>,
    pub error: Option<String>,
}

/// One classification step: `skip` (with `reason`), `check-workspace`
/// (with `workspaceId`) or `interrupted` (with the `error` to record, if any).
#[napi(object)]
pub struct NativeRestartVerdict {
    pub kind: String,
    pub reason: Option<String>,
    pub workspace_id: Option<String>,
    pub error: Option<String>,
}

/// Classify one intent run against its process.
#[napi]
pub fn restart_intent_classify_run(
    run_json: String,
    process: Option<NativeRestartProcess>,
    requested_at: Option<String>,
    workspace_exists: Option<bool>,
) -> Result<NativeRestartVerdict> {
    let run = parse(&run_json)?;
    let process = process.map(|p| RestartProcess {
        archived: p.archived,
        workspace_id: p.workspace_id,
        status: p.status,
        end_time: end_time(p.end),
        error: p.error,
    });
    let verdict =
        ri::classify_restart_run(&run, process.as_ref(), requested_at.as_deref(), workspace_exists);
    let mut out =
        NativeRestartVerdict { kind: String::new(), reason: None, workspace_id: None, error: None };
    match verdict {
        RestartVerdict::Skip(reason) => {
            out.kind = "skip".into();
            out.reason = Some(reason.into());
        }
        RestartVerdict::CheckWorkspace(id) => {
            out.kind = "check-workspace".into();
            out.workspace_id = Some(id);
        }
        RestartVerdict::Interrupted { error } => {
            out.kind = "interrupted".into();
            out.error = error;
        }
    }
    Ok(out)
}

// ---------------------------------------------------------------------------
// Auto-compact
// ---------------------------------------------------------------------------

/// Validated settings, or the validation error.
#[napi(object)]
pub struct NativeAutoCompactSettingsResult {
    pub error: Option<String>,
    pub enabled: Option<bool>,
    pub threshold_tokens: Option<f64>,
}

/// Validate an auto-compact settings body (JSON; `null` for `undefined`).
#[napi]
pub fn auto_compact_parse_settings(body_json: String) -> Result<NativeAutoCompactSettingsResult> {
    let body = parse(&body_json)?;
    Ok(match ac::parse_auto_compact_settings(Some(&body)) {
        Ok(s) => NativeAutoCompactSettingsResult {
            error: None,
            enabled: Some(s.enabled),
            threshold_tokens: Some(s.threshold_tokens),
        },
        Err(e) => NativeAutoCompactSettingsResult {
            error: Some(e.into()),
            enabled: None,
            threshold_tokens: None,
        },
    })
}

/// Whether the provider compacts in the background itself.
#[napi]
pub fn auto_compact_compacts_natively(provider: String, codex_background_compaction: bool) -> bool {
    ac::compacts_natively(&provider, codex_background_compaction)
}

/// Provider-native compaction options (JSON object). `context_window` stands
/// in for a `tokenLimit` the process has not reported yet.
#[napi]
pub fn auto_compact_native_options(
    provider: String,
    metadata_json: Option<String>,
    token_limit_json: Option<String>,
    codex_background_compaction: bool,
    context_window: Option<f64>,
) -> Result<String> {
    let metadata = parse_opt(metadata_json)?;
    let limit = ac::turn_token_limit(parse_opt(token_limit_json)?.as_ref(), context_window);
    Ok(ac::native_compaction_options(
        &provider,
        metadata.as_ref(),
        limit.as_ref(),
        codex_background_compaction,
    )
    .stringify())
}

/// A finite, non-negative `currentTokens`.
#[napi]
pub fn auto_compact_context_usage_tokens(
    current_tokens_json: Option<String>,
) -> Result<Option<f64>> {
    Ok(ac::context_usage_tokens(parse_opt(current_tokens_json)?.as_ref()))
}

/// The state after a settled automatic attempt (JSON).
#[napi]
pub fn auto_compact_settle_state(
    state_json: String,
    outcome: String,
    details_json: String,
    at: String,
) -> Result<String> {
    Ok(ac::settle_auto_compact_state(&parse(&state_json)?, &outcome, &parse(&details_json)?, &at)
        .stringify())
}

/// Metadata after a cancelled queued compaction, or nothing when unchanged.
#[napi]
pub fn auto_compact_cancelled_metadata(
    metadata_json: String,
    task_id: String,
    at: String,
) -> Result<Option<String>> {
    Ok(ac::auto_compact_cancelled_metadata(&parse(&metadata_json)?, &task_id, &at)
        .map(|m| m.stringify()))
}

/// A planned write: the next state and the metadata to store (JSON).
#[napi(object)]
pub struct NativeAutoCompactWrite {
    pub state: String,
    pub metadata: String,
}

fn write_out(w: StateWrite) -> NativeAutoCompactWrite {
    NativeAutoCompactWrite { state: w.state.stringify(), metadata: w.metadata.stringify() }
}

/// Plan saving validated settings.
#[napi]
pub fn auto_compact_plan_save(
    metadata_json: Option<String>,
    enabled: bool,
    threshold_tokens: f64,
    now: String,
) -> Result<NativeAutoCompactWrite> {
    let metadata = parse_opt(metadata_json)?;
    let settings = ac::AutoCompactSettings { enabled, threshold_tokens };
    Ok(write_out(ac::plan_save_auto_compact(metadata.as_ref(), settings, &now)))
}

/// A resume plan: `error` for an unsupported stored state, else the write
/// (none when there is nothing to resume).
#[napi(object)]
pub struct NativeAutoCompactResume {
    pub error: Option<String>,
    pub write: Option<NativeAutoCompactWrite>,
}

/// Plan resuming a paused auto-compact.
#[napi]
pub fn auto_compact_plan_resume(metadata_json: Option<String>) -> Result<NativeAutoCompactResume> {
    let metadata = parse_opt(metadata_json)?;
    Ok(match ac::plan_resume_auto_compact(metadata.as_ref()) {
        Err(e) => NativeAutoCompactResume { error: Some(e.into()), write: None },
        Ok(w) => NativeAutoCompactResume { error: None, write: w.map(write_out) },
    })
}

/// The orchestrator default's metadata, or nothing to write.
#[napi]
pub fn auto_compact_plan_orchestrator(
    metadata_json: Option<String>,
    threshold_tokens: f64,
    now: String,
) -> Result<Option<String>> {
    let metadata = parse_opt(metadata_json)?;
    Ok(ac::plan_orchestrator_auto_compact(metadata.as_ref(), threshold_tokens, &now)
        .map(|m| m.stringify()))
}

/// One conversation turn as the check reads it.
#[napi(object)]
pub struct NativeAutoCompactTurn {
    pub role: String,
    pub display_only: bool,
    pub streaming: bool,
    pub turn_index: f64,
}

/// What the post-response check knows.
#[napi(object)]
pub struct NativeAutoCompactCheckInput {
    pub metadata_json: Option<String>,
    pub provider: String,
    pub codex_background_compaction: bool,
    pub current_tokens_json: Option<String>,
    pub turns: Vec<NativeAutoCompactTurn>,
    /// The bridge can look tasks up.
    pub bridge_has_get_task: bool,
    /// The recorded automatic task's status on the bridge.
    pub bridge_task_status: Option<String>,
    pub bridge_has_compaction_task: bool,
    pub now: String,
}

/// The check's plan: an optional `reconciled` metadata write, then `action`
/// `skip` (`reason`, optional `write`), `failed` (`error`) or `claim`
/// (`write` is the claim).
#[napi(object)]
pub struct NativeAutoCompactCheckPlan {
    pub reconciled: Option<String>,
    pub action: String,
    pub reason: Option<String>,
    pub error: Option<String>,
    pub write: Option<String>,
}

/// Plan the post-response auto-compact check.
#[napi]
pub fn auto_compact_plan_check(
    input: NativeAutoCompactCheckInput,
) -> Result<NativeAutoCompactCheckPlan> {
    let metadata = parse_opt(input.metadata_json)?;
    let tokens = parse_opt(input.current_tokens_json)?;
    let turns: Vec<CheckTurn> = input
        .turns
        .into_iter()
        .map(|t| CheckTurn {
            role: t.role,
            display_only: t.display_only,
            streaming: t.streaming,
            turn_index: t.turn_index,
        })
        .collect();
    let plan = ac::plan_auto_compact_check(&CheckInput {
        metadata: metadata.as_ref(),
        provider: &input.provider,
        codex_background_compaction: input.codex_background_compaction,
        current_tokens: tokens.as_ref(),
        turns: &turns,
        bridge_task_status: input.bridge_has_get_task.then_some(input.bridge_task_status),
        bridge_has_compaction_task: input.bridge_has_compaction_task,
        now: &input.now,
    });
    let mut out = NativeAutoCompactCheckPlan {
        reconciled: plan.reconciled.map(|m| m.stringify()),
        action: String::new(),
        reason: None,
        error: None,
        write: None,
    };
    match plan.outcome {
        CheckOutcome::Skip { reason, write } => {
            out.action = "skip".into();
            out.reason = Some(reason.into());
            out.write = write.map(|m| m.stringify());
        }
        CheckOutcome::Failed { error } => {
            out.action = "failed".into();
            out.error = Some(error.into());
        }
        CheckOutcome::Claim { metadata } => {
            out.action = "claim".into();
            out.write = Some(metadata.stringify());
        }
    }
    Ok(out)
}

/// How an automatic compaction ended.
#[napi(object)]
pub struct NativeAutoCompactSettleInput {
    pub metadata_json: Option<String>,
    pub task_id: Option<String>,
    pub unsupported: bool,
    pub error: Option<String>,
    pub tokens_before: Option<f64>,
    pub current_tokens_json: Option<String>,
    pub token_limit_json: Option<String>,
    pub now: String,
}

/// Plan settling an automatic compaction; nothing when it is not ours.
#[napi]
pub fn auto_compact_plan_settle(
    input: NativeAutoCompactSettleInput,
) -> Result<Option<NativeAutoCompactWrite>> {
    let metadata = parse_opt(input.metadata_json)?;
    let tokens = parse_opt(input.current_tokens_json)?;
    let limit = parse_opt(input.token_limit_json)?;
    let result = SettleResult {
        unsupported: input.unsupported,
        error: input.error,
        tokens_before: input.tokens_before,
    };
    Ok(ac::plan_settle_auto_compaction(
        metadata.as_ref(),
        input.task_id.as_deref(),
        &result,
        tokens.as_ref(),
        limit.as_ref(),
        &input.now,
    )
    .map(write_out))
}

// ---------------------------------------------------------------------------
// Stale tasks
// ---------------------------------------------------------------------------

/// A running task's start and configured timeout.
#[napi(object)]
pub struct NativeStaleTaskInput {
    pub started_at: Option<f64>,
    pub timeout_ms: Option<f64>,
}

/// `ok`, `past-timeout` (mark stale) or `stale` (force-fail with `error`).
#[napi(object)]
pub struct NativeStaleTaskVerdict {
    pub kind: String,
    pub error: Option<String>,
    pub elapsed: Option<String>,
}

/// Judge each running task at `now`.
#[napi]
pub fn stale_task_verdicts(
    tasks: Vec<NativeStaleTaskInput>,
    now: f64,
    default_timeout_ms: f64,
    grace_period_ms: f64,
) -> Vec<NativeStaleTaskVerdict> {
    tasks
        .into_iter()
        .map(|t| {
            let task = RunningTask { started_at: t.started_at, timeout_ms: t.timeout_ms };
            match stale_tasks::stale_verdict(task, now, default_timeout_ms, grace_period_ms) {
                StaleVerdict::Ok => {
                    NativeStaleTaskVerdict { kind: "ok".into(), error: None, elapsed: None }
                }
                StaleVerdict::PastTimeout => NativeStaleTaskVerdict {
                    kind: "past-timeout".into(),
                    error: None,
                    elapsed: None,
                },
                StaleVerdict::Stale { error, elapsed } => NativeStaleTaskVerdict {
                    kind: "stale".into(),
                    error: Some(error),
                    elapsed: Some(elapsed),
                },
            }
        })
        .collect()
}

// ---------------------------------------------------------------------------
// Output pruner
// ---------------------------------------------------------------------------

pub struct OrphanOutputsTask {
    data_dir: String,
    ids: HashSet<String>,
}

impl Task for OrphanOutputsTask {
    type Output = u32;
    type JsValue = u32;

    fn compute(&mut self) -> Result<u32> {
        Ok(output_pruner::cleanup_orphan_outputs(&self.data_dir, &self.ids))
    }

    fn resolve(&mut self, _env: Env, output: u32) -> Result<u32> {
        Ok(output)
    }
}

/// Delete output files whose process is not in `process_ids`.
#[napi(ts_return_type = "Promise<number>")]
pub fn cleanup_orphan_outputs(
    data_dir: String,
    process_ids: Vec<String>,
) -> AsyncTask<OrphanOutputsTask> {
    AsyncTask::new(OrphanOutputsTask { data_dir, ids: process_ids.into_iter().collect() })
}

pub struct StaleQueueEntriesTask {
    data_dir: String,
    ids: HashSet<String>,
}

impl Task for StaleQueueEntriesTask {
    type Output = u32;
    type JsValue = u32;

    fn compute(&mut self) -> Result<u32> {
        output_pruner::cleanup_stale_queue_entries(&self.data_dir, &self.ids)
            .map_err(|QueueCleanupError::Null(message)| Error::new(Status::GenericFailure, message))
    }

    fn resolve(&mut self, _env: Env, output: u32) -> Result<u32> {
        Ok(output)
    }
}

/// Drop `queue.json` entries whose process is not in `process_ids`.
#[napi(ts_return_type = "Promise<number>")]
pub fn cleanup_stale_queue_entries(
    data_dir: String,
    process_ids: Vec<String>,
) -> AsyncTask<StaleQueueEntriesTask> {
    AsyncTask::new(StaleQueueEntriesTask { data_dir, ids: process_ids.into_iter().collect() })
}

// ---------------------------------------------------------------------------
// Chat rules
// ---------------------------------------------------------------------------

/// Runs one rule (`op` names it; see `processes::chat_rules::run`).
#[napi]
pub fn chat_rule_run(op_json: String) -> Result<String> {
    let op = Js::parse(&op_json).ok_or_else(|| Error::new(Status::InvalidArg, "invalid JSON"))?;
    let answer = chat_rules::run(&op).map_err(Error::from_reason)?;
    Ok(answer.stringify().unwrap_or_else(|| "null".into()))
}
