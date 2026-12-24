//! The server's recent log lines (`COC_STORE_OWNER_LOGS=server`) and the live
//! stream of them, `ServerService.WatchLogs`: this process's own lines
//! ([`crate::log_lines`]) and Node's. The log files stay Node's.
//!
//! Node hands every line over (`logs/append`), a few at a time. Its own
//! `WatchLogs`, for the callers it still answers, is `logs/watch` here.
//!
//! Node's side is coc's `server/logging/front-logs.ts`.

use std::collections::VecDeque;
use std::sync::{Arc, Mutex, PoisonError};
use std::time::Duration;

use coc_api::v1::{LogEntry, WatchLogsRequest, WatchLogsResponse};
use coc_base::store_owner::StoreId;
use serde_json::Value;
use tokio::sync::{broadcast, mpsc};
use tokio::time::Instant;

use crate::internal::{self, ChannelError, ErrorCode};
use crate::json;
use crate::services::{encode, Registry};
use crate::streams::Item;

pub const WATCH_LOGS: &str = "coc.v1.ServerService/WatchLogs";
/// Lines kept, and how many a slow reader may fall behind.
const KEPT: usize = 1000;
/// A watch starts with this many recent lines.
const HISTORY: usize = 200;
const HEARTBEAT: Duration = Duration::from_secs(15);

#[derive(Clone)]
pub struct ServerLogs {
    recent: Arc<Mutex<VecDeque<Arc<LogEntry>>>>,
    live: broadcast::Sender<Arc<LogEntry>>,
}

impl Default for ServerLogs {
    fn default() -> Self {
        Self { recent: Arc::default(), live: broadcast::channel(KEPT).0 }
    }
}

fn matches(request: &WatchLogsRequest, entry: &LogEntry) -> bool {
    entry.level >= request.min_level
        && (request.session_id.is_empty() || entry.session_id == request.session_id)
}

impl ServerLogs {
    pub fn append(&self, entries: Vec<LogEntry>) {
        let mut recent = self.recent.lock().unwrap_or_else(PoisonError::into_inner);
        for entry in entries.into_iter().map(Arc::new) {
            if recent.len() == KEPT {
                recent.pop_front();
            }
            recent.push_back(Arc::clone(&entry));
            // An error means that nobody watches.
            let _ = self.live.send(entry);
        }
    }

    /// The recent lines, oldest first, then new ones as they come, and an empty
    /// message every [`HEARTBEAT`]. Ends when `out` closes.
    async fn watch<T>(
        &self,
        request: WatchLogsRequest,
        out: mpsc::Sender<T>,
        encode: impl Fn(&WatchLogsResponse) -> T,
    ) {
        let (mut live, mut entries) = {
            let recent = self.recent.lock().unwrap_or_else(PoisonError::into_inner);
            let found = recent.iter().rev().filter(|entry| matches(&request, entry));
            let mut found: Vec<_> = found.take(HISTORY).map(|entry| (**entry).clone()).collect();
            // Node's lines come a little later than this process's own.
            found.reverse();
            found.sort_by_key(|entry| entry.time.as_ref().map(|at| (at.seconds, at.nanos)));
            // Under the lock, so no line is missed or sent twice.
            (self.live.subscribe(), found)
        };
        let mut beat = tokio::time::interval_at(Instant::now() + HEARTBEAT, HEARTBEAT);
        while out.send(encode(&WatchLogsResponse { entries })).await.is_ok() {
            entries = Vec::new();
            while entries.is_empty() {
                let mut next = tokio::select! {
                    next = live.recv() => next.ok(),
                    _ = beat.tick() => break,
                    () = out.closed() => return,
                };
                // `None` too when lines were lost to a slow reader: go on with the next.
                while let Some(entry) = next {
                    if matches(&request, &entry) {
                        entries.push((*entry).clone());
                    }
                    next = live.try_recv().ok();
                }
            }
        }
    }

    /// Serve the operations Node calls.
    pub fn register(&self, registry: &mut internal::Registry) {
        let store = StoreId::Logs.as_str();
        let invalid = |message| ChannelError::new(ErrorCode::InvalidArgument, message);
        let logs = self.clone();
        registry.register(store, "append", move |body| {
            let logs = logs.clone();
            async move {
                let lines = body["entries"].as_array().ok_or_else(|| invalid("no `entries`"))?;
                let entry = |line: &Value| json::decode(line.as_str()?.as_bytes()).ok();
                let entries: Option<Vec<LogEntry>> = lines.iter().map(entry).collect();
                logs.append(entries.ok_or_else(|| invalid("an entry is not a LogEntry"))?);
                Ok(Value::Null)
            }
        });
        let logs = self.clone();
        registry.register_stream(store, "watch", move |body| {
            let logs = logs.clone();
            async move {
                let request =
                    body["request"].as_str().and_then(|text| json::decode(text.as_bytes()).ok());
                let request =
                    request.ok_or_else(|| invalid("`request` is not a WatchLogsRequest"))?;
                let (out, lines) = mpsc::channel(16);
                tokio::spawn(async move {
                    logs.watch(request, out, |answer| json::encode(answer).into()).await;
                });
                Ok(lines)
            }
        });
    }
}

/// Serve `WatchLogs`.
pub fn register(registry: &mut Registry, logs: &ServerLogs) {
    let logs = logs.clone();
    registry.register_stream(WATCH_LOGS, move |codec, request, out| {
        let logs = logs.clone();
        async move {
            logs.watch(request, out, |answer| Item::Message(encode(codec, answer))).await;
            Ok(())
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    fn line(message: String, level: i32, session: &str) -> LogEntry {
        LogEntry { message, level, session_id: session.into(), ..Default::default() }
    }

    fn watch(logs: &ServerLogs, request: WatchLogsRequest) -> mpsc::Receiver<Vec<String>> {
        let (out, lines) = mpsc::channel(1);
        let logs = logs.clone();
        let messages = |answer: &WatchLogsResponse| {
            answer.entries.iter().map(|entry| entry.message.clone()).collect()
        };
        tokio::spawn(async move { logs.watch(request, out, messages).await });
        lines
    }

    #[tokio::test(start_paused = true)]
    async fn shows_recent_lines_then_new_ones_and_heartbeats() {
        let logs = ServerLogs::default();
        logs.append((0..KEPT + 5).map(|i| line(i.to_string(), 3, "")).collect());
        assert_eq!(logs.recent.lock().unwrap().len(), KEPT);
        let mut all = watch(&logs, WatchLogsRequest::default());
        let first = all.recv().await.unwrap();
        assert_eq!((first.len(), first[0].as_str(), first[199].as_str()), (HISTORY, "805", "1004"));

        let mut some = watch(&logs, WatchLogsRequest { min_level: 4, session_id: "s".into() });
        assert!(some.recv().await.unwrap().is_empty());
        logs.append(vec![
            line("low".into(), 3, "s"),
            line("other".into(), 5, "t"),
            line("hit".into(), 4, "s"),
            line("next".into(), 5, "s"),
        ]);
        assert_eq!(some.recv().await.unwrap(), ["hit", "next"]);
        assert_eq!(all.recv().await.unwrap(), ["low", "other", "hit", "next"]);
        let quiet = Instant::now();
        assert!(some.recv().await.unwrap().is_empty());
        assert!(quiet.elapsed() <= HEARTBEAT);

        drop((all, some));
        tokio::task::yield_now().await;
        assert_eq!(logs.live.receiver_count(), 0);
    }

    #[tokio::test]
    async fn a_reader_that_falls_behind_goes_on_with_what_is_left() {
        let logs = ServerLogs::default();
        let mut slow = watch(&logs, WatchLogsRequest::default());
        assert!(slow.recv().await.unwrap().is_empty());
        logs.append((0..3 * KEPT).map(|i| line(i.to_string(), 3, "")).collect());
        assert_eq!(slow.recv().await.unwrap().last().unwrap(), "2999");
    }
}
