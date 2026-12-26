//! Restart intent: which runs a deliberate shutdown is about to cut off
//! (was coc's `server/processes/restart-intent.ts`).
//!
//! At the start of shutdown `<dataDir>/restart-intent.json` is written
//! synchronously: the time, each running queue run and each chat with a live
//! provider turn. At startup the chats the orphan sweep failed are saved into
//! the same file first, then every listed run is classified: failed during
//! the shutdown means interrupted by the restart (its error is rewritten and
//! it is resumed); anything else is left alone. The file is removed only once
//! the resumes are scheduled.
//!
//! Runs and intents are [`Json`] objects so that a run read back from disk
//! keeps every field (and its key order) when the file is rewritten.

use std::fs;
use std::path::{Path, PathBuf};
use std::sync::LazyLock;

use regress::Regex;

use super::non_blank;
use crate::canvas::js;
use crate::forge_queue::to_queue_process_id;
use crate::repo_groups::values::date_parse;
use crate::store::queue_persistence::NOT_CONTINUED;
use crate::terminal_sessions::iso_string;
use crate::transcripts::json::Json;

pub const RESTART_INTENT_FILE: &str = "restart-intent.json";
/// Error recorded on a run the restart cut off.
pub const RESTART_INTERRUPTED_ERROR: &str = "Interrupted by server restart";
/// A run that failed this long before the intent was written still counts.
pub const RESTART_INTENT_EARLY_MS: f64 = 5_000.0;
/// Failures this soon after the intent are the shutdown's own kills.
pub const RESTART_INTENT_KILL_WINDOW_MS: f64 = 15_000.0;
const ORPHANED_ERROR: &str = "Process orphaned by server restart";

/// Errors that mean the provider process was stopped, not that it failed.
static TERMINATION_ERROR: LazyLock<Regex> = LazyLock::new(|| {
    Regex::with_flags(
        r"\b(exit(?:ed)?(?: with)? code (?:130|137|143)|SIG(?:TERM|INT|KILL|HUP)|killed|orphaned by server restart|server (?:is )?(?:shutting down|restart))",
        "i",
    )
    .expect("valid pattern")
});

/// Whether a completed turn must drop the row's error: only a stale
/// [`RESTART_INTERRUPTED_ERROR`] is cleared.
pub fn is_stale_restart_error(error: Option<&str>) -> bool {
    error.is_some_and(|e| e.starts_with(RESTART_INTERRUPTED_ERROR))
}

/// Whether this is why a restart cut a chat's turn off.
pub fn is_restart_error(error: &str) -> bool {
    error.starts_with(RESTART_INTERRUPTED_ERROR) || error.starts_with(ORPHANED_ERROR)
}

fn intent_path(data_dir: &str) -> PathBuf {
    Path::new(data_dir).join(RESTART_INTENT_FILE)
}

fn obj(entries: Vec<(&str, Json)>) -> Json {
    Json::Obj(entries.into_iter().map(|(k, v)| (k.to_owned(), v)).collect())
}

/// `taskProcessId(task)`: the task's own process, the conversation a follow-up
/// continues, or `queue_<id>`.
fn task_process_id(task: &Json) -> String {
    let payload = task.get("payload");
    non_blank(task.get("processId"))
        .or_else(|| non_blank(payload.and_then(|p| p.get("processId"))))
        .map(str::to_owned)
        .unwrap_or_else(|| to_queue_process_id(js::str_of(task.get("id")).unwrap_or("")))
}

/// A chat whose provider turn is running now.
pub struct LiveTurn {
    pub process_id: Option<Json>,
    pub provider: Option<Json>,
}

/// The runs a shutdown would cut off: running queue tasks, tasks that failed
/// in the last [`RESTART_INTENT_EARLY_MS`], and every chat with a live
/// provider turn. One entry per chat, first seen wins. Tasks are the queue's
/// task objects (only `id`, `processId`, `status`, `completedAt`, `repoId`,
/// `provider` and `payload.{processId,workspaceId,provider}` are read).
pub fn collect_restart_intent_runs(
    running: &[Json],
    recent_history: &[Json],
    now: f64,
    live_turns: &[LiveTurn],
) -> Vec<Json> {
    let at = iso_string(now);
    let mut runs: Vec<(String, Json)> = Vec::new();
    let has = |runs: &Vec<(String, Json)>, id: &str| runs.iter().any(|(k, _)| k == id);
    let add = |runs: &mut Vec<(String, Json)>, task: &Json| {
        let process_id = task_process_id(task);
        if has(runs, &process_id) {
            return;
        }
        let payload = task.get("payload");
        let workspace_id = non_blank(payload.and_then(|p| p.get("workspaceId")))
            .or_else(|| non_blank(task.get("repoId")));
        let provider = non_blank(payload.and_then(|p| p.get("provider")))
            .or_else(|| non_blank(task.get("provider")));
        let mut run = vec![
            ("processId", Json::Str(process_id.clone())),
            ("taskId", task.get("id").cloned().unwrap_or(Json::Null)),
            ("interruptedAt", Json::Str(at.clone())),
        ];
        if let Some(w) = workspace_id {
            run.push(("workspaceId", Json::Str(w.to_owned())));
        }
        if let Some(p) = provider {
            run.push(("provider", Json::Str(p.to_owned())));
        }
        runs.push((process_id, obj(run)));
    };
    for task in running {
        if js::str_of(task.get("status")) == Some("running") {
            add(&mut runs, task);
        }
    }
    for task in recent_history {
        if js::str_of(task.get("status")) != Some("failed") {
            continue;
        }
        if let Some(Json::Num(completed)) = task.get("completedAt") {
            if now - completed <= RESTART_INTENT_EARLY_MS {
                add(&mut runs, task);
            }
        }
    }
    for turn in live_turns {
        let Some(process_id) = non_blank(turn.process_id.as_ref()) else { continue };
        if has(&runs, process_id) {
            continue;
        }
        let mut run = vec![
            ("processId", Json::Str(process_id.to_owned())),
            ("taskId", Json::Str(process_id.to_owned())),
            ("interruptedAt", Json::Str(at.clone())),
        ];
        if let Some(p) = non_blank(turn.provider.as_ref()) {
            run.push(("provider", Json::Str(p.to_owned())));
        }
        runs.push((process_id.to_owned(), obj(run)));
    }
    runs.into_iter().map(|(_, run)| run).collect()
}

fn is_valid_run(run: &Json) -> bool {
    js::truthy(Some(run))
        && ["processId", "taskId", "interruptedAt"]
            .iter()
            .all(|k| matches!(run.get(k), Some(Json::Str(_))))
}

fn run_process_id(run: &Json) -> &str {
    js::str_of(run.get("processId")).unwrap_or("")
}

/// The unconsumed intent, if a valid one is on disk. An intent without an id
/// gets a fresh random one, so it is never the intent a startup read.
pub fn read_restart_intent(data_dir: &str) -> Option<Json> {
    let text = fs::read(intent_path(data_dir)).ok()?;
    let raw = js::parse(&String::from_utf8_lossy(&text))?;
    if !matches!(raw.get("version"), Some(Json::Num(v)) if *v == 1.0) {
        return None;
    }
    let requested_at = js::str_of(raw.get("requestedAt"))?.to_owned();
    let Some(Json::Arr(runs)) = raw.get("runs") else { return None };
    let runs: Vec<Json> = runs.iter().filter(|r| is_valid_run(r)).cloned().collect();
    let id = non_blank(raw.get("id"))
        .map(str::to_owned)
        .unwrap_or_else(crate::triggers::lifecycle::random_uuid);
    let reason =
        if js::str_of(raw.get("reason")) == Some("restart") { "restart" } else { "shutdown" };
    let pid = js::to_number(raw.get("pid"));
    let pid = if pid.is_nan() || pid == 0.0 { 0.0 } else { pid };
    Some(obj(vec![
        ("version", Json::Num(1.0)),
        ("id", Json::Str(id)),
        ("reason", Json::Str(reason.to_owned())),
        ("requestedAt", Json::Str(requested_at)),
        ("pid", Json::Num(pid)),
        ("runs", Json::Arr(runs)),
    ]))
}

fn intent_runs(intent: &Json) -> &[Json] {
    intent.get("runs").and_then(Json::as_array).unwrap_or(&[])
}

fn same_pid(intent: &Json, pid: f64) -> bool {
    matches!(intent.get("pid"), Some(Json::Num(p)) if *p == pid)
}

/// Record the intent, merging an unconsumed one (its runs first, each chat
/// once). A requested restart stays a restart if this process signals after
/// it, and this process keeps its earliest shutdown time. `None` when the
/// file could not be written.
pub fn write_restart_intent(
    data_dir: &str,
    reason: &str,
    runs: &[Json],
    now: f64,
    pid: f64,
) -> Option<Json> {
    let previous = read_restart_intent(data_dir);
    let mut merged: Vec<Json> = Vec::new();
    for run in previous.as_ref().map(intent_runs).unwrap_or(&[]) {
        match merged.iter_mut().find(|r| run_process_id(r) == run_process_id(run)) {
            Some(slot) => *slot = run.clone(),
            None => merged.push(run.clone()),
        }
    }
    for run in runs {
        if !merged.iter().any(|r| run_process_id(r) == run_process_id(run)) {
            merged.push(run.clone());
        }
    }
    let ours = previous.as_ref().filter(|p| same_pid(p, pid));
    let reason = match ours {
        Some(p) if js::str_of(p.get("reason")) == Some("restart") => "restart",
        _ => reason,
    };
    let requested_at = match ours {
        Some(p) => p.get("requestedAt").cloned().unwrap_or(Json::Null),
        None => Json::Str(iso_string(now)),
    };
    let intent = obj(vec![
        ("version", Json::Num(1.0)),
        ("id", Json::Str(crate::triggers::lifecycle::random_uuid())),
        ("reason", Json::Str(reason.to_owned())),
        ("requestedAt", requested_at),
        ("pid", Json::Num(pid)),
        ("runs", Json::Arr(merged)),
    ]);
    fs::create_dir_all(data_dir).ok()?;
    let file = intent_path(data_dir);
    let mut tmp = file.clone().into_os_string();
    tmp.push(format!(".{}.tmp", js::number_string(pid)));
    fs::write(&tmp, intent.stringify()).ok()?;
    fs::rename(&tmp, &file).ok()?;
    Some(intent)
}

/// Collect the runs (see [`collect_restart_intent_runs`]) and record them.
pub fn record_restart_intent(
    data_dir: &str,
    running: &[Json],
    history: &[Json],
    live_turns: &[LiveTurn],
    reason: &str,
    now: f64,
    pid: f64,
) -> Option<Json> {
    let runs = collect_restart_intent_runs(running, history, now, live_turns);
    write_restart_intent(data_dir, reason, &runs, now, pid)
}

/// Save the chats a startup sweep failed into the intent before any resume
/// is scheduled. Chats already listed keep their entry. Returns the intent
/// now on disk (`None` only when the write failed, or there is no intent and
/// nothing to add).
pub fn record_startup_recovery(
    data_dir: &str,
    swept: &[String],
    now: f64,
    pid: f64,
) -> Option<Json> {
    let at = iso_string(now);
    let previous = read_restart_intent(data_dir);
    let listed: Vec<&str> =
        previous.as_ref().map(intent_runs).unwrap_or(&[]).iter().map(run_process_id).collect();
    let mut added: Vec<&str> = Vec::new();
    for id in swept {
        if !added.contains(&id.as_str()) && !listed.contains(&id.as_str()) {
            added.push(id);
        }
    }
    if added.is_empty() {
        return previous;
    }
    let reason = previous
        .as_ref()
        .and_then(|p| js::str_of(p.get("reason")))
        .unwrap_or("shutdown")
        .to_owned();
    let runs: Vec<Json> = added
        .iter()
        .map(|id| {
            obj(vec![
                ("processId", Json::Str((*id).to_owned())),
                ("taskId", Json::Str((*id).to_owned())),
                ("interruptedAt", Json::Str(at.clone())),
            ])
        })
        .collect();
    write_restart_intent(data_dir, &reason, &runs, now, pid)
}

/// Chats to resume, each once, in order.
pub fn merge_restart_candidates(lists: &[Vec<String>]) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for id in lists.iter().flatten() {
        if !out.contains(id) {
            out.push(id.clone());
        }
    }
    out
}

/// Remove the intent once its resumes are scheduled, only when it is still
/// the one read at startup.
pub fn clear_restart_intent(data_dir: &str, intent_id: &str) {
    let current = read_restart_intent(data_dir);
    if current.as_ref().and_then(|i| js::str_of(i.get("id"))) != Some(intent_id) {
        return;
    }
    let _ = fs::remove_file(intent_path(data_dir));
}

/// A process's `endTime` as the store returned it.
#[derive(Clone, Debug)]
pub enum EndTime {
    Missing,
    /// A `Date` (its `getTime()`, possibly `NaN`).
    Date(f64),
    /// A stored string.
    Text(String),
}

fn to_ms_text(value: Option<&str>) -> Option<f64> {
    let value = value.filter(|v| !v.is_empty())?;
    Some(date_parse(value)).filter(|ms| ms.is_finite())
}

fn end_ms(end: &EndTime) -> Option<f64> {
    match end {
        EndTime::Missing => None,
        EndTime::Date(ms) => Some(*ms).filter(|ms| ms.is_finite()),
        EndTime::Text(text) => to_ms_text(Some(text)),
    }
}

/// Whether a failed run ended because the shutdown stopped it.
pub fn failed_by_shutdown(
    end_time: &EndTime,
    error: Option<&str>,
    interrupted_at: Option<&str>,
    requested_at: Option<&str>,
) -> bool {
    let Some(ended) = end_ms(end_time) else { return false };
    let shutdown_at = to_ms_text(requested_at)
        .unwrap_or(f64::INFINITY)
        .min(to_ms_text(interrupted_at).unwrap_or(f64::INFINITY));
    if !shutdown_at.is_finite() {
        return false;
    }
    if ended < shutdown_at - RESTART_INTENT_EARLY_MS {
        return false;
    }
    if ended <= shutdown_at + RESTART_INTENT_KILL_WINDOW_MS {
        return true;
    }
    TERMINATION_ERROR.find(error.unwrap_or("")).is_some()
}

/// What classification reads off a stored process.
#[derive(Clone, Debug)]
pub struct RestartProcess {
    pub archived: bool,
    /// `metadata.workspaceId` when it is a string.
    pub workspace_id: Option<String>,
    pub status: String,
    pub end_time: EndTime,
    pub error: Option<String>,
}

/// One run's classification step.
#[derive(Clone, Debug, PartialEq)]
pub enum RestartVerdict {
    /// Left alone, for this reason.
    Skip(&'static str),
    /// Ask whether this workspace still exists, then classify again.
    CheckWorkspace(String),
    /// Interrupted by the restart; `error` is the error to record, when the
    /// row does not carry the restart error yet.
    Interrupted { error: Option<String> },
}

/// Classify one intent run against its process (`None`: deleted or
/// unreadable). Without `workspace_exists`, a run with an owning workspace
/// answers [`RestartVerdict::CheckWorkspace`] first.
pub fn classify_restart_run(
    run: &Json,
    process: Option<&RestartProcess>,
    requested_at: Option<&str>,
    workspace_exists: Option<bool>,
) -> RestartVerdict {
    let Some(proc) = process else { return RestartVerdict::Skip("deleted") };
    if proc.archived {
        return RestartVerdict::Skip("archived");
    }
    let workspace_id =
        proc.workspace_id.as_deref().filter(|w| !crate::schedules::js_trim(w).is_empty());
    let run_workspace = js::str_of(run.get("workspaceId")).filter(|w| !w.is_empty());
    if let (Some(r), Some(w)) = (run_workspace, workspace_id) {
        if r != w {
            return RestartVerdict::Skip("workspace-moved");
        }
    }
    if let Some(owner) = workspace_id.or(run_workspace) {
        match workspace_exists {
            None => return RestartVerdict::CheckWorkspace(owner.to_owned()),
            Some(false) => return RestartVerdict::Skip("workspace-removed"),
            Some(true) => {}
        }
    }
    match proc.status.as_str() {
        "running" => return RestartVerdict::Skip("not-interrupted"),
        "cancelling" | "cancelled" => return RestartVerdict::Skip("cancelled"),
        "completed" => return RestartVerdict::Skip("completed"),
        "queued" => return RestartVerdict::Skip("queued"),
        "failed" => {}
        _ => return RestartVerdict::Skip("not-interrupted"),
    }
    if proc.error.as_deref().is_some_and(|error| error.starts_with(NOT_CONTINUED)) {
        return RestartVerdict::Skip("not-continued");
    }
    let interrupted_at = js::str_of(run.get("interruptedAt"));
    if !failed_by_shutdown(&proc.end_time, proc.error.as_deref(), interrupted_at, requested_at) {
        return RestartVerdict::Skip("provider-failure");
    }
    let error = proc.error.as_deref().unwrap_or("");
    if error.starts_with(RESTART_INTERRUPTED_ERROR) {
        return RestartVerdict::Interrupted { error: None };
    }
    let cause = if !error.is_empty() && error != ORPHANED_ERROR {
        format!(" ({error})")
    } else {
        String::new()
    };
    RestartVerdict::Interrupted { error: Some(format!("{RESTART_INTERRUPTED_ERROR}{cause}")) }
}
