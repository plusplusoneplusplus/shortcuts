//! The ledger of completion notices: one row per job a chat handed off, with
//! the turns still to be announced and the ones already done.

use sha2::{Digest, Sha256};

use super::files::{
    self, count, filled, flag_or_absent, json, replace_file, safe_integer, strings, Saved,
};
use super::js::{self, Re};
use crate::preferences::Val;

/// Rows kept per workspace, counting the one being added.
const MAX_JOBS: usize = 500;
const RETENTION_MS: f64 = 30.0 * 24.0 * 60.0 * 60.0 * 1_000.0;

/// The rows of `workspace_id`, as JSON.
///
/// Without `file`, the Teams rows of `archived_file` are imported into it once;
/// the archive, written before the WhatsApp transport was replaced, is left as
/// it is. A failed import is an error, so a later save or restart never
/// imports stale delivery evidence again.
pub fn read_ledger(file: &str, archived_file: &str, workspace_id: &str) -> Result<String, String> {
    let invalid = || format!("Invalid messaging job notices for workspace {workspace_id}");
    let (saved, importing) = match files::read_json(file)? {
        Saved::Missing => (files::read_json(archived_file)?, true),
        saved => (saved, false),
    };
    let mut rows = match saved {
        Saved::Missing => return Ok("[]".into()),
        Saved::Value(Val::Arr(rows)) => rows,
        _ => return Err(invalid()),
    };
    if importing {
        rows.retain(|row| {
            row.get("origin").and_then(|origin| origin.get("connector")).and_then(Val::as_str)
                == Some("teams")
        });
    }
    if !rows.iter().all(|row| valid_job(row, workspace_id)) {
        return Err(invalid());
    }
    let text = json(&Val::Arr(rows));
    if importing {
        replace_file(file, &text)?;
    }
    Ok(text)
}

/// Whether `value` names the chat a job came from.
pub fn is_job_origin(value: &Val) -> bool {
    let absent_or = |key: &str, valid: &dyn Fn(&Val) -> bool| value.get(key).is_none_or(valid);
    matches!(value.get("connector").and_then(Val::as_str), Some("whatsapp" | "teams"))
        && filled(value.get("chatKey"))
        && absent_or("threadId", &|id| filled(Some(id)))
        && absent_or("desktopMirror", &|pin| {
            ["workspaceId", "processId", "requestId", "bindingId"]
                .into_iter()
                .all(|key| filled(pin.get(key)))
        })
}

fn is_terminal(status: Option<&Val>) -> bool {
    matches!(status.and_then(Val::as_str), Some("completed" | "failed" | "cancelled"))
}

fn is_array(value: Option<&Val>) -> bool {
    matches!(value, Some(Val::Arr(_)))
}

fn valid_job(row: &Val, workspace_id: &str) -> bool {
    let text = |key: &str| row.get(key).and_then(Val::as_str);
    let has_task = row.get("taskId").is_some_and(Val::truthy);
    let auto = row.get("autoCompact");
    let start_key = text("taskId").map(|id| format!("{id}:start"));
    let valid_pending = |entry: &Val| {
        is_terminal(entry.get("status"))
            || (entry.get("status").and_then(Val::as_str) == Some("running")
                && auto.is_some_and(Val::truthy)
                && start_key.is_some()
                && entry.get("taskId").and_then(Val::as_str) == start_key.as_deref())
    };
    let valid_auto = |auto: &Val| {
        has_task
            && safe_integer(auto.get("turnIndex")).is_some()
            && flag_or_absent(auto.get("started"))
    };
    let valid_result = |result: &Val| {
        has_task
            && ["body", "repo", "title"]
                .into_iter()
                .all(|key| result.get(key).is_some_and(|value| value.as_str().is_some()))
            && is_terminal(result.get("status"))
    };
    let chunks = strings(row.get("resultChunks")).map_or(0, |chunks| chunks.len());
    let desktop = row.get("origin").is_some_and(|origin| origin.get("desktopMirror").is_some());

    text("workspaceId") == Some(workspace_id)
        && filled(row.get("processId"))
        && row.get("origin").is_some_and(is_job_origin)
        && text("createdAt").is_some()
        && is_array(row.get("done"))
        && matches!(row.get("pending"), Some(Val::Arr(entries)) if entries.iter().all(valid_pending))
        && is_array(row.get("noticeIds"))
        && auto.is_none_or(valid_auto)
        && row.get("result").is_none_or(valid_result)
        && (row.get("sending").is_none() || text("sending").is_some())
        && (row.get("resultChunks").is_none()
            || (row.get("result").is_some() && desktop && chunks > 0))
        && row
            .get("resultAttemptedPartCount")
            .is_none_or(|parts| count(Some(parts)).is_some_and(|parts| parts <= chunks as u64))
}

/// Which rows, by index, stay when a job is added at `now`: the newest within
/// retention. `created` holds each row's creation time (`NaN` when unreadable).
pub fn jobs_to_keep(created: &[f64], now: f64) -> Vec<usize> {
    let cutoff = now - RETENTION_MS;
    let mut kept: Vec<usize> = (0..created.len()).filter(|&i| created[i] >= cutoff).collect();
    kept.drain(..kept.len().saturating_sub(MAX_JOBS - 1));
    kept
}

/// The receipt a desktop result part names in its first line.
#[derive(Debug, PartialEq)]
pub struct ResultMarker {
    /// A job's task id, or its [`result_label`] in Teams.
    pub receipt: String,
    /// Counted from 1, at most `total`.
    pub part: u32,
    pub total: u32,
}

/// Reads the marker of a message CoC may have sent as a desktop result part.
pub fn result_marker(teams: bool, text: &str) -> Option<ResultMarker> {
    thread_local! {
        static TAG: Re = Re::new("<[^>]*>", "g");
        static WHATSAPP: Re = Re::new(
            r"^CoC · Desktop result · Receipt ([A-Za-z0-9_-]{1,256}) · Part ([1-9]\d*)\/([1-9]\d*)(?: |$)", "");
        static TEAMS: Re = Re::new(
            r"^CoC · Request ([A-Za-z0-9_-]{1,256}) · Part ([1-9]\d*)\/([1-9]\d*) ?Desktop result(?: |$)", "");
    }
    let mut text = js::units(text);
    if teams {
        text = TAG.with(|tag| tag.replace_all(&text, |_, out| out.push(u16::from(b' '))));
    }
    let text = super::echo::collapse(&text);
    let marker = if teams { &TEAMS } else { &WHATSAPP };
    let found = marker.with(|marker| marker.exec(&text))?;
    let group = |n| js::string(js::group(&text, &found, n));
    let (part, total) = (group(2).parse().ok()?, group(3).parse().ok()?);
    (part <= total).then(|| ResultMarker { receipt: group(1), part, total })
}

/// How a Teams part names its receipt.
pub fn result_label(receipt: &str) -> String {
    Sha256::digest(receipt.as_bytes()).iter().map(|byte| format!("{byte:02x}")).collect()
}
