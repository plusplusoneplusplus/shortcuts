//! Project threads that resolve themselves: a thread asks once its work is
//! done, and is resolved when its turn has ended, nothing waits on the user
//! and its pull requests have merged. Requests outlive a restart in
//! `thread_resolve_requests`.

use super::text;
use crate::ralph::json::Js;
use crate::sqlite::{Database, Parameters, Result, Row, Value};

/// A request older than this is dropped: its pull requests never settled.
const MAX_AGE_MS: f64 = 14.0 * 86_400_000.0;
/// How long after its turn a thread may resolve: the pull requests a turn
/// opened are linked to it as the turn finishes.
const SETTLE_MS: f64 = 30_000.0;

/// What happens to a request: `resolve` the thread, `wait`, `drop` the
/// request, or decide by its `pullRequests` ([`pull_request_verdict`]).
pub(super) fn verdict(thread: &Js) -> &'static str {
    let number = |key: &str| match thread.prop(key) {
        Js::Num(at) => Some(at),
        _ => None,
    };
    let now = number("now").unwrap_or(f64::NAN);
    if number("requestedAt").is_some_and(|at| now - at > MAX_AGE_MS) {
        return "drop";
    }
    match text(&thread.prop("status")) {
        // No status: the thread is gone.
        "" | "failed" | "cancelled" => return "drop",
        "completed" => {}
        _ => return "wait",
    }
    let settled = number("endedAt").is_some_and(|at| now - at >= SETTLE_MS);
    if thread.prop("needsUser").truthy() || !settled {
        return "wait";
    }
    "pullRequests"
}

/// Waits for an open pull request, and drops the request when all of them
/// closed without merging.
pub(super) fn pull_request_verdict(states: &[&str]) -> &'static str {
    if states.iter().any(|state| !matches!(*state, "merged" | "closed")) {
        "wait"
    } else if !states.is_empty() && !states.contains(&"merged") {
        "drop"
    } else {
        "resolve"
    }
}

fn bound(values: &[&str]) -> Parameters {
    Parameters::Positional(values.iter().map(|value| Value::Text((*value).to_owned())).collect())
}

/// The pending requests, one per chat.
#[derive(Clone)]
pub struct ThreadResolveRequests {
    database: Database,
}

impl ThreadResolveRequests {
    /// Creates the table when it is missing.
    pub fn new(database: Database) -> Result<Self> {
        database.exec(
            "CREATE TABLE IF NOT EXISTS thread_resolve_requests (
                process_id TEXT PRIMARY KEY,
                requested_at TEXT NOT NULL
            )",
        )?;
        Ok(Self { database })
    }

    pub fn request(&self, process_id: &str, at: &str) -> Result<()> {
        self.database
            .prepare("INSERT OR REPLACE INTO thread_resolve_requests (process_id, requested_at) VALUES (?, ?)")
            .run(&bound(&[process_id, at]))?;
        Ok(())
    }

    /// Whether there was a request to drop. Reads first, so that a chat
    /// without one, the usual case, takes no write lock.
    pub fn cancel(&self, process_id: &str) -> Result<bool> {
        let one = bound(&[process_id]);
        let find = "SELECT 1 AS hit FROM thread_resolve_requests WHERE process_id = ?";
        if self.database.prepare(find).get(&one)?.is_none() {
            return Ok(false);
        }
        let dropped = self
            .database
            .prepare("DELETE FROM thread_resolve_requests WHERE process_id = ?")
            .run(&one)?;
        Ok(dropped.changes > 0)
    }

    /// Every `(chat, time)`, oldest first.
    pub fn list(&self) -> Result<Vec<(String, String)>> {
        let rows = self
            .database
            .prepare("SELECT process_id, requested_at FROM thread_resolve_requests ORDER BY requested_at")
            .all(&Parameters::None)?;
        let column = |row: &Row, name: &str| match row.get(name) {
            Some(Value::Text(value)) => value.clone(),
            _ => String::new(),
        };
        Ok(rows
            .iter()
            .map(|row| (column(row, "process_id"), column(row, "requested_at")))
            .collect())
    }
}
