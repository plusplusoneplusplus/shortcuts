//! Finished runs leave a durable, ordered outbox with the write of their final
//! reply and status. The sender hands each one to the peer channel, or directly
//! to the local project's ledger. Both paths use the listing's run keys and
//! receipts, so replay after a crash is harmless. Listings remain the fallback
//! for older hosts. No reply is taken from a change notification.
//! Capture failures roll back only their savepoint: the reply is still saved
//! and the listing can recover its result.

use std::collections::HashMap;
use std::path::PathBuf;
use std::time::Duration;

use coc_native_core::devtunnel::js::utf16_prefix;
use coc_native_core::dreams::{iso_from_millis, now_millis};
use coc_native_core::ralph::json::Js;
use coc_native_core::remote_servers::store::RemoteServerStore;
use coc_native_core::repo_groups::{file, values::is_group_id};
use coc_native_core::sqlite::{Database, Error};
use coc_native_core::store::documents::Documents;
use coc_native_core::store::process_ops::{get_process_head_json, get_turns_json};
use tokio_util::sync::CancellationToken;

use crate::own_peers::THREAD_RUN;
use crate::services::sandbox_reads::{rule, sandbox_record};
use crate::services::sandbox_results::THREADS;
use crate::services::sandbox_service::blocking;
use crate::stores::Stores;

const OUTBOX: &str = "thread-run-outbox";
const HEADS: &str = "thread-run-heads";
const TEXT_MAX: usize = 32_000;
const EVERY: Duration = Duration::from_secs(30);
const KEPT_MS: i64 = 24 * 60 * 60 * 1000;

fn sql_error(error: impl std::fmt::Display) -> Error {
    Error::InvalidArgument(error.to_string())
}

/// Called inside the transaction that stores the final reply/status. Nothing
/// is sent until that transaction commits. Keeping one key per chat also makes
/// startup recovery and later changes of the same run cheap and idempotent.
pub fn capture(database: &Database, process: &str) -> Result<bool, Error> {
    // Nested in the reply's transaction, this is a savepoint. A failed write
    // must remove even the part of the capture that had already succeeded.
    database.transaction(|| capture_inner(database, process))
}

pub(crate) fn capture_or_log(database: &Database, process: &str) -> bool {
    match capture(database, process) {
        Ok(queued) => queued,
        Err(error) => {
            eprintln!("[coc-server] cannot capture a thread run; keeping the reply and leaving reporting to the listing: {error}");
            false
        }
    }
}

fn capture_inner(database: &Database, process: &str) -> Result<bool, Error> {
    let Some(head) = get_process_head_json(database, process, true)? else {
        return Ok(false);
    };
    let mut head = Js::parse(&head).ok_or_else(|| sql_error("the run's chat is not JSON"))?;
    if !matches!(head.prop("status").js_string().as_str(), "completed" | "failed" | "cancelled") {
        return Ok(false);
    }
    let workspace = head.prop("metadata").prop("workspaceId").js_string();
    let Some(sandbox) = workspace.strip_prefix("sandbox-") else { return Ok(false) };
    let mut record = sandbox_record(database, sandbox).map_err(sql_error)?;
    if !record.prop("origin").prop("project").truthy() {
        return Ok(false);
    }
    for field in ["endTime", "lastEventAt", "startTime"] {
        if let Js::Num(ms) = head.prop(field) {
            head.set(field, Js::Str(iso_from_millis(ms as i64)));
        }
    }
    let chat = rule("chats.rows", Js::obj(vec![("chats", Js::Arr(vec![head.clone()]))]))
        .map_err(sql_error)?;
    let Js::Arr(chats) = chat else { return Ok(false) };
    let Some(chat) = chats.first() else { return Ok(false) };
    if !chat.prop("endTime").truthy() {
        return Ok(false);
    }
    let key =
        format!("run:{}:{}", chat.prop("status").js_string(), chat.prop("endTime").js_string());
    let id = head.prop("id").js_string();
    let heads = Documents::new(database.clone(), HEADS)?;
    let saved_key = Js::str(&key).stringify().unwrap_or_default();
    if heads.get("chats", &id)?.as_deref() == Some(saved_key.as_str()) {
        return Ok(false);
    }
    let turns = get_turns_json(database, process)?;
    let turns = Js::parse(&turns).ok_or_else(|| sql_error("the run's turns are not JSON"))?;
    let result = rule(
        "threads.endedRun",
        Js::obj(vec![("process", head), ("chat", chat.clone()), ("turns", turns)]),
    )
    .map_err(sql_error)?;
    if !result.truthy() {
        return Ok(false);
    }
    let mut result = result;
    for field in ["reply", "error"] {
        if let Js::Str(text) = result.prop(field) {
            result.set(field, Js::Str(utf16_prefix(&text, TEXT_MAX)));
        }
    }
    let local = record.prop("local");
    let origin = record.prop("origin");
    let receiver_id = if local.truthy() {
        Js::Undef
    } else {
        RemoteServerStore::new(database.clone())?
            .list()
            .map_err(|error| sql_error(format!("{error:?}")))?
            .iter()
            .find(|server| server_identity(server) == origin.prop("server"))
            .map_or(Js::Undef, |server| server.prop("id"))
    };
    record = Js::Obj(
        record
            .spread_entries()
            .into_iter()
            .filter(|(name, _)| !matches!(name.as_str(), "origin" | "available" | "startup"))
            .collect(),
    );
    record.set("chats", Js::Arr(vec![chat.clone()]));
    let event =
        Js::obj(vec![("project", origin.prop("project")), ("sandbox", record), ("result", result)]);
    let event_id = format!("{sandbox}:{id}:{key}");
    let now = now_millis();
    let entry = Js::obj(vec![
        ("queuedAt", Js::Num(now as f64)),
        ("peer", origin.prop("server")),
        ("receiverId", receiver_id),
        ("local", local),
        ("id", Js::Str(event_id)),
        ("payload", event),
    ]);
    let next = heads
        .get("sequence", "next")?
        .map(|s| s.parse::<u64>().map_err(sql_error))
        .transpose()?
        .unwrap_or(0)
        .checked_add(1)
        .ok_or_else(|| sql_error("the thread run sequence is exhausted"))?;
    let outbox = Documents::new(database.clone(), OUTBOX)?;
    outbox.put("", &format!("{next:020}"), &entry.stringify().unwrap_or_default(), now)?;
    heads.put("sequence", "next", &next.to_string(), now)?;
    heads.put("chats", &id, &saved_key, now)?;
    Ok(true)
}

/// A local listing can run before the sender. Read the outbox after the
/// listing, so successfully captured runs cannot pass older outbox entries.
/// Entries already handed over were first committed to the project's ledger;
/// a capture failure or an expired entry falls back to the listing.
pub(crate) fn local_pending(
    database: &Database,
    folder: &Option<PathBuf>,
    project: &str,
    process: &str,
) -> Result<Vec<Js>, String> {
    let outbox = Documents::new(database.clone(), OUTBOX).map_err(|e| e.to_string())?;
    let mut runs = vec![];
    for (_, entry) in outbox.list("").map_err(|e| e.to_string())? {
        let entry = Js::parse(&entry).ok_or("a thread run is not JSON")?;
        let payload = entry.prop("payload");
        if expired(&entry)
            || !entry.prop("local").truthy()
            || payload.prop("project") != Js::str(project)
            || process_of(&payload) != process
        {
            continue;
        }
        if discard(database, folder, &entry, &Ok(vec![]))?.is_some() {
            continue;
        }
        runs.push(payload);
    }
    Ok(runs)
}

fn server_identity(server: &Js) -> Js {
    let known = server.prop("knownIdentity");
    if known.truthy() {
        known
    } else {
        server.prop("expectedIdentity")
    }
}

fn process_of(payload: &Js) -> String {
    match payload.prop("sandbox").prop("chats") {
        Js::Arr(chats) => {
            chats.first().map(|chat| chat.prop("processId").js_string()).unwrap_or_default()
        }
        _ => String::new(),
    }
}

fn expired(entry: &Js) -> bool {
    let queued = entry.prop("queuedAt").to_number();
    // Entries saved before queuedAt was added still have their run's end time.
    let queued = if queued.is_finite() {
        queued as i64
    } else {
        let payload = entry.prop("payload");
        let Js::Arr(chats) = payload.prop("sandbox").prop("chats") else { return true };
        let Some(chat) = chats.first() else { return true };
        let Ok(at) = chrono::DateTime::parse_from_rfc3339(&chat.prop("endTime").js_string()) else {
            return true;
        };
        at.timestamp_millis()
    };
    now_millis().saturating_sub(queued) >= KEPT_MS
}

#[derive(Clone, Debug, Eq, Hash, PartialEq)]
enum Receiver {
    Peer(String),
    Local { project: String, process: String },
}

impl Receiver {
    fn of(entry: &Js) -> Self {
        if entry.prop("local").truthy() {
            let payload = entry.prop("payload");
            Self::Local {
                project: payload.prop("project").js_string(),
                process: process_of(&payload),
            }
        } else {
            Self::Peer(entry.prop("peer").js_string())
        }
    }
}

/// Why an entry can be discarded, checked independently of other receivers.
/// A remote project's deletion is acknowledged by the existing peer handler;
/// only local project/thread existence can be checked on this server.
fn discard(
    database: &Database,
    folder: &Option<PathBuf>,
    entry: &Js,
    registered: &Result<Vec<Js>, String>,
) -> Result<Option<&'static str>, String> {
    if expired(entry) {
        return Ok(Some("expired after 24 hours"));
    }
    let payload = entry.prop("payload");
    let process = process_of(&payload);
    if get_process_head_json(database, &process, true).map_err(|e| e.to_string())?.is_none() {
        return Ok(Some("the thread is gone"));
    }
    match Receiver::of(entry) {
        Receiver::Peer(peer) => {
            let servers = registered.as_ref().map_err(Clone::clone)?;
            let id = entry.prop("receiverId");
            if id.truthy() {
                let Some(server) = servers.iter().find(|server| server.prop("id") == id) else {
                    return Ok(Some("the server is no longer registered"));
                };
                let identity = server_identity(server);
                if !identity.truthy() {
                    return Err("the receiver's identity is not known yet".into());
                }
                if identity != Js::str(&peer) {
                    return Ok(Some("the registered server's identity changed"));
                }
            }
            // Hosting need not be reciprocal: a project's server may only
            // dial in, with no registration here. No remembered registration
            // means there is no proof of removal; wait for its stream or TTL.
            Ok(None)
        }
        Receiver::Local { project, process } => {
            if !is_group_id(&project) {
                return Ok(Some("the project is gone"));
            }
            let folder = folder.as_ref().ok_or("the chat database is not open")?;
            let path = PathBuf::from(file::group_root(&folder.to_string_lossy(), &project))
                .join(file::GROUP_FILE_NAME);
            match std::fs::metadata(path) {
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                    return Ok(Some("the project is gone"))
                }
                Err(error) => return Err(error.to_string()),
                Ok(_) => {}
            }
            let threads = Documents::new(database.clone(), THREADS).map_err(|e| e.to_string())?;
            let mut unreadable = false;
            for (_, link) in threads.list(&project).map_err(|e| e.to_string())? {
                let Some(link) = Js::parse(&link) else {
                    unreadable = true;
                    continue;
                };
                let sandbox = payload.prop("sandbox");
                let named = link.prop("sandboxId") == sandbox.prop("id")
                    || link.prop("id") == sandbox.prop("requestId");
                if link.prop("serverId") == Js::str("local")
                    && named
                    && (link.prop("processId") == Js::str(&process)
                        || link.prop("state") == Js::str("preparing"))
                {
                    return Ok(None);
                }
            }
            if unreadable {
                return Err("a local thread is not JSON".into());
            }
            Ok(Some("the thread is gone"))
        }
    }
}

/// Keeps failures across passes so a receiver is logged only when it starts
/// waiting and when it resumes or is abandoned. Order is per receiver: one
/// peer, or one local project's thread, cannot hold up any other receiver.
pub struct Sender {
    stores: Stores,
    problems: HashMap<Receiver, String>,
}

impl Sender {
    pub fn new(stores: Stores) -> Self {
        Self { stores, problems: HashMap::new() }
    }

    fn transitions(
        &mut self,
        waiting: HashMap<Receiver, String>,
        discarded: HashMap<Receiver, String>,
    ) -> Vec<String> {
        let mut messages = vec![];
        for (receiver, reason) in &waiting {
            if !self.problems.contains_key(receiver) {
                messages.push(format!("thread runs for {receiver:?} are waiting: {reason}"));
            }
        }
        for receiver in self.problems.keys() {
            if !waiting.contains_key(receiver) {
                let reason =
                    discarded.get(receiver).map(String::as_str).unwrap_or("delivery resumed");
                messages.push(format!("thread runs for {receiver:?} stopped waiting: {reason}"));
            }
        }
        for (receiver, reason) in discarded {
            if !self.problems.contains_key(&receiver) && !waiting.contains_key(&receiver) {
                messages.push(format!("thread runs for {receiver:?} were discarded: {reason}"));
            }
        }
        self.problems = waiting;
        messages
    }

    pub async fn drain(&mut self) -> Result<(), String> {
        let chats = self.stores.chats.as_ref().ok_or("the chat database is not open")?;
        let (database, folder) =
            (chats.get().ok_or("the chat database is not open")?, chats.data_dir());
        let outbox = Documents::new(database.clone(), OUTBOX).map_err(|e| e.to_string())?;
        let read = outbox.clone();
        let registry = database.clone();
        let (entries, registered) = blocking(move || {
            let entries = read.list("").map_err(|e| e.to_string())?;
            let registered = RemoteServerStore::new(registry)
                .map_err(|e| e.to_string())
                .and_then(|store| store.list().map_err(|e| format!("{e:?}")));
            Ok((entries, registered))
        })
        .await?;
        let (mut waiting, mut discarded) = (HashMap::new(), HashMap::new());
        for (key, entry) in entries {
            let Some(entry) = Js::parse(&entry) else {
                let outbox = outbox.clone();
                blocking(move || outbox.delete("", &key).map_err(|e| e.to_string())).await?;
                eprintln!("[coc-server] discarded an invalid thread run; the listing will find its result");
                continue;
            };
            let receiver = Receiver::of(&entry);
            let (db, root, check, servers) =
                (database.clone(), folder.clone(), entry.clone(), registered.clone());
            let checked = blocking(move || Ok(discard(&db, &root, &check, &servers))).await?;
            let reason = match checked {
                Ok(Some(reason)) => {
                    discarded.insert(receiver.clone(), reason.to_owned());
                    let outbox = outbox.clone();
                    blocking(move || outbox.delete("", &key).map_err(|e| e.to_string())).await?;
                    continue;
                }
                Err(error) => Some(error),
                Ok(None) => None,
            };
            // Later entries for a waiting receiver stay behind its first one.
            if waiting.contains_key(&receiver) {
                continue;
            }
            let outcome = match reason {
                Some(reason) => Err(reason),
                None => self.hand_over(&entry).await,
            };
            if let Err(reason) = outcome {
                waiting.insert(receiver, reason);
                continue;
            }
            let outbox = outbox.clone();
            blocking(move || outbox.delete("", &key).map_err(|e| e.to_string())).await?;
        }
        for message in self.transitions(waiting, discarded) {
            eprintln!("[coc-server] {message}");
        }
        Ok(())
    }

    async fn hand_over(&self, entry: &Js) -> Result<(), String> {
        let payload = entry.prop("payload");
        if entry.prop("local").truthy() {
            let reports =
                self.stores.thread_starts.as_ref().ok_or("the threads are not open")?.reports();
            if !reports.local_run_ended(&payload.prop("project").js_string(), payload).await? {
                return Err("the local thread is still starting".into());
            }
        } else {
            let peer = entry.prop("peer").js_string();
            let links = self.stores.peer_channel.as_ref().ok_or("the event channel is not open")?;
            if !links.can_send(&peer) {
                return Err("the peer is not connected".into());
            }
            links.send(
                &peer,
                THREAD_RUN,
                &payload.stringify().unwrap_or_default(),
                None,
                Some(&entry.prop("id").js_string()),
            )?;
        }
        Ok(())
    }
}

/// Replay on startup, wake after committed captures and inbound connections,
/// and look every 30 seconds only for entries left waiting or cross-process writes.
pub async fn start(stores: Stores, stop: CancellationToken) {
    let Some(chats) = &stores.chats else { return };
    let committed = chats.live_turns().thread_runs();
    let connections =
        stores.peer_channel.as_ref().map(|links| links.connections_changed()).unwrap_or_default();
    let mut sender = Sender::new(stores);
    let mut failed = false;
    loop {
        match sender.drain().await {
            Err(error) if !failed => {
                eprintln!("[coc-server] cannot read the thread run outbox: {error}");
                failed = true;
            }
            Ok(()) if failed => {
                eprintln!("[coc-server] reading the thread run outbox resumed");
                failed = false;
            }
            _ => {}
        }
        tokio::select! {
            _ = stop.cancelled() => return,
            _ = committed.notified() => {},
            _ = connections.notified() => {},
            _ = tokio::time::sleep(EVERY) => {}
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn receiver_problems_are_logged_only_at_the_start_and_end() {
        let mut sender = Sender::new(Stores::default());
        let peer = Receiver::Peer("peer".into());
        let waiting = HashMap::from([(peer.clone(), "not connected".into())]);
        assert_eq!(sender.transitions(waiting.clone(), HashMap::new()).len(), 1);
        assert!(sender.transitions(waiting.clone(), HashMap::new()).is_empty());
        assert!(sender.transitions(waiting, HashMap::new()).is_empty());
        let resumed = sender.transitions(HashMap::new(), HashMap::new());
        assert_eq!(resumed.len(), 1);
        assert!(resumed[0].contains("delivery resumed"));
        assert!(sender.transitions(HashMap::new(), HashMap::new()).is_empty());

        sender.transitions(HashMap::from([(peer.clone(), "not connected".into())]), HashMap::new());
        let discarded = sender.transitions(
            HashMap::new(),
            HashMap::from([(peer, "the server is no longer registered".into())]),
        );
        assert_eq!(discarded.len(), 1, "discarding ends the existing problem once");
        assert!(discarded[0].contains("no longer registered"));
    }
}
