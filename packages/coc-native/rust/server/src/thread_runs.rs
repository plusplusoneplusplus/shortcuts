//! Finished runs leave a durable, ordered outbox with the write of their final
//! reply and status. The sender hands each one to the peer channel, or directly
//! to the local project's ledger. Both paths use the listing's run keys and
//! receipts, so replay after a crash is harmless. Listings remain the fallback
//! for older hosts. No reply is taken from a change notification.

use std::time::Duration;

use coc_native_core::devtunnel::js::utf16_prefix;
use coc_native_core::dreams::{iso_from_millis, now_millis};
use coc_native_core::ralph::json::Js;
use coc_native_core::sqlite::{Database, Error};
use coc_native_core::store::documents::Documents;
use coc_native_core::store::process_ops::{get_process_head_json, get_turns_json};
use tokio_util::sync::CancellationToken;

use crate::own_peers::THREAD_RUN;
use crate::services::sandbox_reads::{rule, sandbox_record};
use crate::services::sandbox_service::blocking;
use crate::stores::Stores;

const OUTBOX: &str = "thread-run-outbox";
const HEADS: &str = "thread-run-heads";
const TEXT_MAX: usize = 32_000;
const EVERY: Duration = Duration::from_secs(1);

fn sql_error(error: impl std::fmt::Display) -> Error {
    Error::InvalidArgument(error.to_string())
}

/// Called inside the transaction that stores the final reply/status. Nothing
/// is sent until that transaction commits. Keeping one key per chat also makes
/// startup recovery and later changes of the same run cheap and idempotent.
pub fn capture(database: &Database, process: &str) -> Result<(), Error> {
    let Some(mut head) =
        get_process_head_json(database, process, true)?.as_deref().and_then(Js::parse)
    else {
        return Ok(());
    };
    if !matches!(head.prop("status").js_string().as_str(), "completed" | "failed" | "cancelled") {
        return Ok(());
    }
    let workspace = head.prop("metadata").prop("workspaceId").js_string();
    let Some(sandbox) = workspace.strip_prefix("sandbox-") else { return Ok(()) };
    let mut record = sandbox_record(database, sandbox).map_err(sql_error)?;
    if !record.prop("origin").prop("project").truthy() {
        return Ok(());
    }
    for field in ["endTime", "lastEventAt", "startTime"] {
        if let Js::Num(ms) = head.prop(field) {
            head.set(field, Js::Str(iso_from_millis(ms as i64)));
        }
    }
    let chat = rule("chats.rows", Js::obj(vec![("chats", Js::Arr(vec![head.clone()]))]))
        .map_err(sql_error)?;
    let Js::Arr(chats) = chat else { return Ok(()) };
    let Some(chat) = chats.first() else { return Ok(()) };
    if !chat.prop("endTime").truthy() {
        return Ok(());
    }
    let key =
        format!("run:{}:{}", chat.prop("status").js_string(), chat.prop("endTime").js_string());
    let id = head.prop("id").js_string();
    let heads = Documents::new(database.clone(), HEADS)?;
    let saved_key = Js::str(&key).stringify().unwrap_or_default();
    if heads.get("chats", &id)?.as_deref() == Some(saved_key.as_str()) {
        return Ok(());
    }
    let turns = get_turns_json(database, process)?;
    let turns = Js::parse(&turns).ok_or_else(|| sql_error("the run's turns are not JSON"))?;
    let result = rule(
        "threads.endedRun",
        Js::obj(vec![("process", head), ("chat", chat.clone()), ("turns", turns)]),
    )
    .map_err(sql_error)?;
    if !result.truthy() {
        return Ok(());
    }
    let mut result = result;
    for field in ["reply", "error"] {
        if let Js::Str(text) = result.prop(field) {
            result.set(field, Js::Str(utf16_prefix(&text, TEXT_MAX)));
        }
    }
    let local = record.prop("local");
    let origin = record.prop("origin");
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
    let entry = Js::obj(vec![
        ("peer", origin.prop("server")),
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
    let now = now_millis();
    let outbox = Documents::new(database.clone(), OUTBOX)?;
    outbox.put("", &format!("{next:020}"), &entry.stringify().unwrap_or_default(), now)?;
    heads.put("sequence", "next", &next.to_string(), now)?;
    heads.put("chats", &id, &saved_key, now)?;
    Ok(())
}

/// A local listing can run before the sender. Read the outbox after the
/// listing: every run the listing names was committed with its outbox entry.
/// Entries already removed were first committed to the project's ledger.
pub(crate) fn local_pending(
    database: &Database,
    project: &str,
    process: &str,
) -> Result<Vec<Js>, String> {
    let outbox = Documents::new(database.clone(), OUTBOX).map_err(|e| e.to_string())?;
    let mut runs = vec![];
    for (_, entry) in outbox.list("").map_err(|e| e.to_string())? {
        let entry = Js::parse(&entry).ok_or("a thread run is not JSON")?;
        let payload = entry.prop("payload");
        if !entry.prop("local").truthy() || payload.prop("project") != Js::str(project) {
            continue;
        }
        let Js::Arr(chats) = payload.prop("sandbox").prop("chats") else { continue };
        if chats.iter().any(|chat| chat.prop("processId") == Js::str(process)) {
            runs.push(payload);
        }
    }
    Ok(runs)
}

/// One durable batch, in commit order. A failed handoff keeps that entry and
/// everything after it. A successful remote handoff is durable in PeerLinks;
/// a local one is durable in ThreadReports before its outbox entry is removed.
pub async fn drain(stores: &Stores) -> Result<(), String> {
    let database = stores
        .chats
        .as_ref()
        .and_then(|chats| chats.get())
        .ok_or("the chat database is not open")?;
    let outbox = Documents::new(database, OUTBOX).map_err(|e| e.to_string())?;
    let read = outbox.clone();
    let entries = blocking(move || read.list("").map_err(|e| e.to_string())).await?;
    for (key, entry) in entries {
        let entry = Js::parse(&entry).ok_or("a thread run is not JSON")?;
        let payload = entry.prop("payload");
        if entry.prop("local").truthy() {
            let reports =
                stores.thread_starts.as_ref().ok_or("the threads are not open")?.reports();
            if !reports
                .local_run_ended(&payload.prop("project").js_string(), payload.clone())
                .await?
            {
                return Err("the local thread is still starting".into());
            }
        } else {
            let links = stores.peer_channel.as_ref().ok_or("the event channel is not open")?;
            links.send(
                &entry.prop("peer").js_string(),
                THREAD_RUN,
                &payload.stringify().unwrap_or_default(),
                None,
                Some(&entry.prop("id").js_string()),
            )?;
        }
        let outbox = outbox.clone();
        blocking(move || outbox.delete("", &key).map(|_| ()).map_err(|e| e.to_string())).await?;
    }
    Ok(())
}

/// At startup replay committed ends; thereafter the small outbox is read at
/// most a second after a commit, independently of the listing/report timers.
pub async fn start(stores: Stores, stop: CancellationToken) {
    loop {
        if let Err(error) = drain(&stores).await {
            eprintln!("[coc-server] cannot hand back a thread run: {error}");
        }
        tokio::select! {
            _ = stop.cancelled() => return,
            _ = tokio::time::sleep(EVERY) => {}
        }
    }
}
