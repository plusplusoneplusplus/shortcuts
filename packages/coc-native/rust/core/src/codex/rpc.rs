//! One-shot exchanges with a fresh `codex app-server`: read the account's
//! rate limits, and compact a thread. Each spawns its own process, runs the
//! exchange and stops it; nothing is shared with [`super::client`].
//!
//! Ported from the Codex service's `runAppServerRpc` callers in coc's agent providers
//! (`readRateLimitsViaStdioAppServer`, `compactSession`): the same requests in
//! the same order (`initialize`, `initialized` and the first call are sent at
//! once), the same completion rules and the same error texts, except that an
//! early exit keeps the last 500 characters of stderr, as every other Codex
//! exit message does.

use std::sync::mpsc;
use std::time::{Duration, Instant};

use super::client::CLIENT_INFO;
use super::{CodexAppServerConnection, CodexAppServerEvent, CodexAppServerSpawnOptions};
use crate::transcripts::json::{write_js_string, Json};

/// How long reading rate limits may take.
pub const RATE_LIMITS_TIMEOUT: Duration = Duration::from_secs(10);
/// The rate limit read's timeout error.
pub const RATE_LIMITS_TIMED_OUT: &str = "Codex app-server stdio RPC timed out";

const EXITED: &str = "Codex app-server exited";

/// Why a compaction failed.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum CompactError {
    /// The app-server has no `thread/compact/start` (-32601).
    Unsupported,
    Failed(String),
}

/// A finished compaction's token totals: the first `thread/tokenUsage/updated`
/// total seen (before compacting) and the last (after).
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Compaction {
    pub first_total: Option<f64>,
    pub latest_total: Option<f64>,
}

struct Exchange {
    connection: CodexAppServerConnection,
    events: mpsc::Receiver<Vec<CodexAppServerEvent>>,
}

impl Exchange {
    fn start(spawn: &CodexAppServerSpawnOptions) -> Result<Self, String> {
        let (tx, events) = mpsc::channel();
        let connection =
            CodexAppServerConnection::spawn(&spawn.to_spawn_options(), move |batch| {
                let _ = tx.send(batch);
            })?;
        let exchange = Self { connection, events };
        exchange.connection.request("initialize", Some(CLIENT_INFO)).map_err(|e| e.to_string())?;
        exchange.connection.notify("initialized", Some("{}")).map_err(|e| e.to_string())?;
        Ok(exchange)
    }

    fn request(&self, method: &str, params: &str) -> Result<u32, String> {
        self.connection.request(method, Some(params)).map_err(|e| e.to_string())
    }

    /// The next batch, or `None` at the deadline.
    fn next(&self, deadline: Option<Instant>) -> Option<Vec<CodexAppServerEvent>> {
        match deadline {
            Some(deadline) => {
                self.events.recv_timeout(deadline.saturating_duration_since(Instant::now())).ok()
            }
            None => self.events.recv().ok(),
        }
    }
}

impl Drop for Exchange {
    fn drop(&mut self) {
        self.connection.dispose();
    }
}

/// `Codex app-server exited (exit code N): …` as `<prefix> (exit code N): …`;
/// anything else (a failed spawn) as it is.
fn exit_error(reason: &str, prefix: &str) -> String {
    match reason.strip_prefix(EXITED) {
        Some(rest) => format!("{prefix}{rest}"),
        None => reason.to_owned(),
    }
}

/// `account/rateLimits/read` on a fresh app-server: its `result` as JSON text
/// (`None` when the answer had none).
pub fn read_rate_limits(
    spawn: &CodexAppServerSpawnOptions,
    timeout: Duration,
) -> Result<Option<String>, String> {
    let deadline = Instant::now() + timeout;
    let exchange = Exchange::start(spawn)?;
    let id = exchange.request("account/rateLimits/read", "{}")?;
    loop {
        let Some(batch) = exchange.next(Some(deadline)) else {
            return Err(RATE_LIMITS_TIMED_OUT.into());
        };
        for event in batch {
            match event {
                CodexAppServerEvent::Response { id: answered, outcome } if answered == id => {
                    return outcome.map_err(|error| error.message);
                }
                CodexAppServerEvent::Closed { reason } => {
                    return Err(exit_error(
                        &reason,
                        "Codex app-server stdio exited before returning rate limits",
                    ));
                }
                _ => {}
            }
        }
    }
}

/// Compact `thread_id` on a fresh app-server: `thread/resume`, then
/// `thread/compact/start`, done at the thread's `thread/compacted` or its
/// `contextCompaction` item. No deadline: compaction takes as long as it
/// takes. `customInstructions` are not supported by the app-server.
pub fn compact_thread(
    spawn: &CodexAppServerSpawnOptions,
    thread_id: &str,
) -> Result<Compaction, CompactError> {
    let exchange = Exchange::start(spawn).map_err(CompactError::Failed)?;
    let mut params = String::from(r#"{"threadId":"#);
    write_js_string(&mut params, thread_id);
    params.push('}');
    let resume = exchange.request("thread/resume", &params).map_err(CompactError::Failed)?;
    let mut compact = None;
    let mut totals = Compaction::default();
    loop {
        let Some(batch) = exchange.next(None) else {
            return Err(CompactError::Failed(
                "Codex app-server stdio exited before completing compaction".into(),
            ));
        };
        for event in batch {
            match event {
                CodexAppServerEvent::Response { id, outcome } if id == resume => match outcome {
                    Err(error) => {
                        return Err(CompactError::Failed(format!(
                            "Codex thread/resume failed for thread {thread_id}: {}",
                            error.message
                        )))
                    }
                    Ok(_) => {
                        compact = Some(
                            exchange
                                .request("thread/compact/start", &params)
                                .map_err(CompactError::Failed)?,
                        );
                    }
                },
                CodexAppServerEvent::Response { id, outcome: Err(error) }
                    if Some(id) == compact =>
                {
                    return Err(if error.code.as_deref() == Some("-32601") {
                        CompactError::Unsupported
                    } else {
                        CompactError::Failed(error.message)
                    });
                }
                CodexAppServerEvent::Notification { method, params } => {
                    let params = params.as_deref().and_then(Json::parse);
                    let params = params.as_ref();
                    let on_thread = params.and_then(|p| p.get("threadId")).and_then(Json::as_str)
                        == Some(thread_id);
                    if !on_thread {
                        continue;
                    }
                    match method.as_str() {
                        "thread/tokenUsage/updated" => {
                            if let Some(total) = params.and_then(usage_total) {
                                totals.first_total.get_or_insert(total);
                                totals.latest_total = Some(total);
                            }
                        }
                        "thread/compacted" => return Ok(totals),
                        "item/completed" if params.is_some_and(is_compaction_item) => {
                            return Ok(totals)
                        }
                        _ => {}
                    }
                }
                CodexAppServerEvent::Closed { reason } => {
                    return Err(CompactError::Failed(exit_error(
                        &reason,
                        "Codex app-server stdio exited before completing compaction",
                    )));
                }
                _ => {}
            }
        }
    }
}

/// `tokenUsage.last.totalTokens ?? tokenUsage.total.totalTokens`, when a number.
fn usage_total(params: &Json) -> Option<f64> {
    let usage = params.get("tokenUsage")?;
    let pick = |key: &str| {
        usage.get(key).and_then(|part| part.get("totalTokens")).filter(|v| !matches!(v, Json::Null))
    };
    match pick("last").or_else(|| pick("total"))? {
        Json::Num(n) => Some(*n),
        _ => None,
    }
}

/// A `contextCompaction` item (or the snake-case `context_compaction`).
fn is_compaction_item(params: &Json) -> bool {
    let Some(item) = params.get("item") else {
        return false;
    };
    let kind = match item.get("type").filter(|v| !matches!(v, Json::Null)) {
        Some(kind) => Some(kind),
        None => item.get("item_type"),
    };
    matches!(kind.and_then(Json::as_str), Some("contextCompaction" | "context_compaction"))
}

#[cfg(test)]
mod tests;
