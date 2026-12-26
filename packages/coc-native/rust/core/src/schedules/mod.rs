//! Chat-loop crons, one-shot wakeups and repo-defined schedules: the rules
//! coc's cron and schedule subsystems decide by.
//!
//! - [`clock_marks`]: what each schedule's clock waits for, kept across
//!   restarts, and what to do about a time that passed meanwhile.
//! - [`cron_policy`]: whether a cron tick fires, skips, pauses or expires, how
//!   a finished tick, pause, resume or cancel changes the cron, and when a
//!   wakeup is due.
//! - [`repo_on`]: the GitHub Actions style `on:` block of a repo schedule file.
//! - [`repo_file`]: a parsed `.github/schedules/*.yaml` document to a schedule
//!   entry.
//! - [`repo_overrides`]: the machine-local `repo-schedule-overrides.json`.
//! - [`yaml_store`]: the schedule YAML coc writes (user schedules, repo
//!   schedules, snapshot imports), in js-yaml's exact output.
//! - [`files`]: those files read back, both kinds.
//! - [`store_service`]: the changes to schedule files, by name, for the
//!   process that owns the `schedules` store.
//! - [`repo_event_diff`]: two polls of a repo's PRs, issues, releases or
//!   workflow runs to repo events.
//! - [`repo_event_store`]: the poller's cursors, receipts, skips and item
//!   chats in the shared `documents` table.
//! - [`repo_items`]: the GitHub and Azure DevOps lists those polls read.
//! - [`repo_event_watch`]: which workspaces to poll, and whether an event
//!   fires a schedule or is skipped.
//! - [`request`]: the schedule create and update request bodies.
//! - [`fire`]: API tokens, the untrusted payload block, the hourly limits and
//!   which chat a run continues.
//! - [`tasks`]: a schedule and what fired it to the queue task.
//! - [`rules`]: the stateless operations of the last four, by name.
//!
//! The rows live in [`crate::store::cron`] and [`crate::store::schedule_run`].
//! The clocks and the runs are coc's `schedule-manager.ts`, or coc-server's
//! `schedule_runs.rs` when it owns them.

pub mod clock_marks;
pub mod cron_policy;
pub mod files;
pub mod fire;
pub mod repo_event_diff;
pub mod repo_event_store;
pub mod repo_event_watch;
pub mod repo_file;
pub mod repo_items;
pub mod repo_on;
pub mod repo_overrides;
pub mod request;
pub mod rules;
pub mod store_service;
pub mod tasks;
pub mod yaml_store;

use crate::notes_fs::timestamp::format_iso_instant;
use crate::transcripts::json::{write_js_number, Json};

/// `RangeError` message `toISOString` throws for an invalid date.
pub const INVALID_TIME: &str = "Invalid time value";

/// `new Date(ms).toISOString()`, or [`INVALID_TIME`] where it would throw.
pub fn iso_from_ms(ms: f64) -> Result<String, String> {
    if !ms.is_finite() || ms.abs() > 8.64e15 {
        return Err(INVALID_TIME.to_owned());
    }
    Ok(format_iso_instant(ms.trunc() as i64))
}

/// `String.prototype.trim`: JavaScript white space and line terminators.
pub fn js_trim(text: &str) -> &str {
    text.trim_matches(|c: char| {
        matches!(
            c,
            '\t' | '\n'
                | '\u{0B}'
                | '\u{0C}'
                | '\r'
                | ' '
                | '\u{A0}'
                | '\u{1680}'
                | '\u{2028}'
                | '\u{2029}'
                | '\u{202F}'
                | '\u{205F}'
                | '\u{3000}'
                | '\u{FEFF}'
        ) || ('\u{2000}'..='\u{200A}').contains(&c)
    })
}

/// JavaScript truthiness of a JSON value.
pub fn truthy(value: Option<&Json>) -> bool {
    match value {
        None | Some(Json::Null) => false,
        Some(Json::Bool(value)) => *value,
        Some(Json::Num(value)) => *value != 0.0 && !value.is_nan(),
        Some(Json::Str(value)) => !value.is_empty(),
        Some(Json::Arr(_)) | Some(Json::Obj(_)) => true,
    }
}

/// `String(value)` for a JSON value.
pub fn js_string(value: &Json) -> String {
    match value {
        Json::Null => "null".to_owned(),
        Json::Bool(value) => value.to_string(),
        Json::Num(value) => {
            let mut out = String::new();
            if value.is_nan() {
                out.push_str("NaN");
            } else {
                write_js_number(&mut out, *value);
            }
            out
        }
        Json::Str(value) => value.clone(),
        // Array.prototype.join: null and undefined items are empty.
        Json::Arr(items) => items
            .iter()
            .map(|item| if matches!(item, Json::Null) { String::new() } else { js_string(item) })
            .collect::<Vec<_>>()
            .join(","),
        Json::Obj(_) => "[object Object]".to_owned(),
    }
}

/// Set `key` on an object, keeping its position when it already exists.
pub(crate) fn set_key(entries: &mut Vec<(String, Json)>, key: &str, value: Json) {
    match entries.iter_mut().find(|(k, _)| k == key) {
        Some(entry) => entry.1 = value,
        None => entries.push((key.to_owned(), value)),
    }
}
