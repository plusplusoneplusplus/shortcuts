//! Full sandboxes for `sandbox_service`: one (`GetSandbox`) and those made for
//! one origin (`ListSandboxes` with `origin`), each with its chats as a thread
//! row shows them, and what the engine of this process knows: what closing one
//! would cut short and the machine's capacity. Was `get`, `list`,
//! `closeCheck` and `status` of coc's `server/sandboxes/sandbox-service.ts`,
//! which Node still uses.

use std::collections::{BTreeSet, HashMap};
use std::sync::Arc;

use coc_api::v1::{
    GetSandboxCapacityResponse, GetSandboxRequest, GetSandboxResponse, ListSandboxesResponse,
};
use coc_native_core::canvas::store::CanvasStore;
use coc_native_core::llm_tools::{Host, HostFuture, ToolError};
use coc_native_core::ralph::json::Js;
use coc_native_core::sandboxes::engine::Refusal;
use coc_native_core::sandboxes::{run, run_ready};
use coc_native_core::sqlite::process_reads::ProcessFilter;
use coc_native_core::sqlite::Database;
use coc_native_core::store::cron::{crons_by_process, wakeups_by_process};
use coc_native_core::store::documents::Documents;
use coc_native_core::store::process_index::{final_reply_preview, summaries_json, ReplyPreviews};
use coc_native_core::transcripts::json::Json;
use tokio::sync::Notify;

use super::sandbox_messages::{
    capacity_message, close_check_message, items, sandbox_list_message, sandbox_message, text,
};
use super::sandbox_thread_asks::ThreadStarts;
use super::sandbox_service::{blocking, chat_facts, read_records, Context, NoHost, NO_HOST};
use super::{failed, Answer, Code, ConnectError};
use crate::chat_database::ChatDatabase;
use crate::rpc::Upstream;
use crate::sandboxes::{EngineHost, Sandboxes, COLLECTION, RECORDS_KEY};

/// The `documents` collection of the sandbox threads' first chats.
const FIRST_CHATS: &str = "sandbox-first-chats";

#[derive(Clone)]
pub struct Reads {
    pub chats: ChatDatabase,
    pub node: Upstream,
    /// `None` while Node owns the sandboxes.
    pub sandboxes: Option<Sandboxes>,
    /// Threads' sandboxes are asked for here, not by Node.
    pub starts: Option<ThreadStarts>,
    /// Told when a sandbox with a first chat is prepared, if `starts` starts them.
    pub prepared: Option<Arc<Notify>>,
    previews: Arc<Previews>,
}

/// Kept between reads: finding one takes a chat's last turns.
#[derive(Default)]
struct Previews {
    rows: ReplyPreviews,
    finals: ReplyPreviews,
}

/// A refusal of the engine as Node answers it (`CODE` in `rpc/sandbox-service.ts`).
pub fn refused(refusal: Refusal) -> Answer {
    let code = match refusal.status {
        Some(400) => Code::InvalidArgument,
        Some(403) => Code::PermissionDenied,
        Some(404) => Code::NotFound,
        Some(409) => Code::FailedPrecondition,
        Some(429 | 507) => Code::ResourceExhausted,
        Some(502 | 503) => Code::Unavailable,
        _ => Code::Internal,
    };
    ConnectError::new(code, refusal.message).into()
}

pub fn unreadable(error: impl std::fmt::Display) -> Answer {
    failed("reading the sandboxes", error)
}

impl Reads {
    pub fn new(chats: ChatDatabase, node: Upstream, sandboxes: Option<Sandboxes>) -> Self {
        Self { chats, node, sandboxes, starts: None, prepared: None, previews: Arc::default() }
    }

    pub fn store(&self) -> Result<Store, Answer> {
        let store = Store::open(&self.chats).ok_or(Answer::Decline)?;
        Ok(Store { previews: Arc::clone(&self.previews), ..store })
    }

    pub async fn get(&self, request: GetSandboxRequest) -> Result<GetSandboxResponse, Answer> {
        if request.close_check && self.sandboxes.is_none() {
            return Err(Answer::Decline);
        }
        let store = self.store()?;
        let context = Context::ask(&self.node, &BTreeSet::new()).await?;
        let database = store.database.clone();
        let (record, sandbox) = blocking(move || {
            let record = store.record(&request.id)?;
            if record == Js::Undef {
                return Ok((record, None));
            }
            if record.prop("status") == Js::str("removed") {
                return Ok((record, None));
            }
            let sandbox = sandbox_message(&store.with_chats(&record, &context.last_output)?)?;
            Ok((record, Some(sandbox)))
        })
        .await
        .map_err(unreadable)?;
        // This server's own sandboxes stay readable while hosting is off.
        if !record.prop("local").truthy() {
            hosting(context.enabled)?;
        }
        let Some(sandbox) = sandbox else {
            return Err(ConnectError::new(Code::NotFound, "Sandbox not found").into());
        };
        let close_check = match request.close_check {
            true => Some(self.close_check(record, database).await?),
            false => None,
        };
        Ok(GetSandboxResponse { sandbox: Some(sandbox), close_check })
    }

    pub async fn close_check(
        &self,
        record: Js,
        database: Database,
    ) -> Result<coc_api::v1::SandboxCloseCheck, Answer> {
        let (_, engine) = self.engine()?;
        let args = Js::obj(vec![("record", record)]);
        let host = Rules { engine, database };
        let check = run("host.closeCheck", &args, &Js::obj(vec![]), &host).await;
        let check = check.map_err(|error| refused(error.into()))?;
        Ok(close_check_message(&check))
    }

    /// The sandboxes made for `origin` (`server` or `server:project`), newest first.
    pub async fn of_origin(&self, origin: String) -> Result<ListSandboxesResponse, Answer> {
        let store = self.store()?;
        let context = Context::ask(&self.node, &BTreeSet::new()).await?;
        hosting(context.enabled)?;
        let sandboxes = blocking(move || {
            let records = store.of_origin(&origin)?;
            let full = |record| sandbox_list_message(&store.with_chats(record, &context.last_output)?);
            records.iter().map(full).collect::<Result<_, _>>()
        });
        Ok(ListSandboxesResponse { sandboxes: sandboxes.await.map_err(unreadable)? })
    }

    pub async fn capacity(&self) -> Result<GetSandboxCapacityResponse, Answer> {
        if self.sandboxes.is_none() || self.chats.get().is_none() {
            return Err(Answer::Decline);
        }
        let context = Context::ask(&self.node, &BTreeSet::new()).await?;
        let (engine, _) = self.engine()?;
        let args = Js::obj(vec![("enabled", Js::Bool(context.enabled))]);
        let status = engine.call("status", args).await.map_err(refused)?;
        let free = status.prop("disk").prop("freeBytes");
        let warnings = self.disk_warnings(&context, &free).await?;
        capacity_message(&status, &warnings).map_err(unreadable)
    }

    pub fn engine(&self) -> Result<(crate::sandboxes::SandboxEngine, EngineHost), Answer> {
        let opened = self.sandboxes.as_ref().and_then(Sandboxes::opened);
        opened.ok_or_else(|| {
            ConnectError::new(Code::Unavailable, "The sandboxes are still being opened").into()
        })
    }
}

/// Another server's sandboxes are shown only while hosting is on.
fn hosting(enabled: bool) -> Result<(), Answer> {
    match enabled {
        true => Ok(()),
        false => Err(ConnectError::new(Code::PermissionDenied, NO_HOST).into()),
    }
}

/// What the rules ask (`rulesHost` in Node): the chats here, the rest as the engine.
pub struct Rules {
    pub engine: EngineHost,
    pub database: Database,
}

impl Host for Rules {
    fn call<'a>(&'a self, op: &'a str, args: Vec<Js>) -> HostFuture<'a> {
        let first = args.first().cloned().unwrap_or(Js::Undef);
        let read = match op {
            "chats" => chat_facts,
            "hasScheduledWork" => has_scheduled_work,
            _ => return self.engine.call(op, args),
        };
        let database = self.database.clone();
        Box::pin(async move {
            blocking(move || read(&database, &first)).await.map_err(ToolError::new)
        })
    }
}

/// Whether one of the chats `ids` has a wake-up to come or an active cron: it
/// means to come back to its folder.
fn has_scheduled_work(database: &Database, ids: &Js) -> Result<Js, String> {
    let failed = |error: coc_native_core::sqlite::Error| error.to_string();
    for id in items(ids).iter().map(text) {
        let wakeups = wakeups_by_process(database, &id).map_err(failed)?;
        let crons = crons_by_process(database, &id).map_err(failed)?;
        if wakeups.iter().any(|wakeup| wakeup.status == "pending")
            || crons.iter().any(|cron| cron.status == "active")
        {
            return Ok(Js::Bool(true));
        }
    }
    Ok(Js::Bool(false))
}

/// The open database and the artifacts of its data directory.
pub struct Store {
    pub database: Database,
    canvases: CanvasStore,
    previews: Arc<Previews>,
}

/// One of the rules that asks nothing.
pub fn rule(op: &str, args: Js) -> Result<Js, String> {
    rule_at(op, args, &Js::obj(vec![]))
}

/// [`rule`] for one that reads the clock in `ctx` (`nowMs`).
pub fn rule_at(op: &str, args: Js, ctx: &Js) -> Result<Js, String> {
    // As the addon gets it: JSON text, so an undefined value is no key.
    let args = args.stringify().and_then(|text| Js::parse(&text)).unwrap_or(Js::Null);
    let done = run_ready(op, &args, ctx, &NoHost);
    done.ok_or_else(|| format!("{op} had to wait"))?.map_err(|error| error.message)
}

/// The sandbox's record; `Undef` when there is none.
pub fn sandbox_record(database: &Database, id: &str) -> Result<Js, String> {
    let documents = Documents::new(database.clone(), COLLECTION);
    let record = documents.and_then(|documents| documents.get(RECORDS_KEY, id));
    let Some(record) = record.map_err(|error| error.to_string())? else {
        return Ok(Js::Undef);
    };
    Js::parse(&record).ok_or_else(|| format!("the record of {id} is not JSON"))
}

impl Store {
    /// `None` until the chat database is open.
    pub fn open(chats: &ChatDatabase) -> Option<Self> {
        let canvases = CanvasStore::new(&chats.data_dir()?.to_string_lossy());
        Some(Self { database: chats.get()?, canvases, previews: Arc::default() })
    }

    /// The sandbox's record; `Undef` when there is none.
    pub fn record(&self, id: &str) -> Result<Js, String> {
        sandbox_record(&self.database, id)
    }

    /// The records made for `origin` (`server` or `server:project`), newest first.
    pub fn of_origin(&self, origin: &str) -> Result<Vec<Js>, String> {
        let mut records = read_records(&self.database)?;
        records.retain(|record| {
            let from = record.prop("origin");
            let (server, project) = (text(&from.prop("server")), text(&from.prop("project")));
            server == origin || (!project.is_empty() && format!("{server}:{project}") == origin)
        });
        records.sort_by_key(|record| std::cmp::Reverse(text(&record.prop("createdAt"))));
        Ok(records)
    }

    /// The record with its first chat and its chats, newest reply and
    /// artifacts included (`withChats`). A closed sandbox's chats keep their
    /// history, so they are listed too.
    pub fn with_chats(
        &self,
        record: &Js,
        last_output: &HashMap<String, String>,
    ) -> Result<Js, String> {
        let mut record = record.clone();
        if let Some(chat) = self.first_chat(&text(&record.prop("id")))? {
            record.set("firstChat", chat);
        }
        let status = text(&record.prop("status"));
        if status == "preparing" || status == "failed" {
            return Ok(record);
        }
        let workspace = record.prop("workspaceId");
        let rows =
            rule("chats.rows", Js::obj(vec![("chats", chat_facts(&self.database, &workspace)?)]))?;
        // As in Node, a record without a workspace is read as having every chat.
        let workspace = match &workspace {
            Js::Str(id) => Some(id.as_str()),
            _ => None,
        };
        let rows = self.with_status_lines(workspace, rows, last_output)?;
        let rows = match workspace {
            Some(workspace) => self.with_artifacts(workspace, rows),
            None => rows,
        };
        record.set("chats", rows);
        Ok(record)
    }

    pub fn first_chats(&self) -> Result<Documents, String> {
        Documents::new(self.database.clone(), FIRST_CHATS).map_err(|error| error.to_string())
    }

    pub fn first_chat(&self, id: &str) -> Result<Option<Js>, String> {
        let chat = self.first_chats()?.get(RECORDS_KEY, id);
        let Some(chat) = chat.map_err(|error| error.to_string())? else { return Ok(None) };
        let chat = Js::parse(&chat).ok_or_else(|| format!("the first chat of {id} is not JSON"))?;
        Ok(Some(chat))
    }

    /// Each chat's latest reply and live status. A finished chat's reply is its
    /// latest run's final answer, not the start of that run's text.
    fn with_status_lines(
        &self,
        workspace: Option<&str>,
        rows: Js,
        last_output: &HashMap<String, String>,
    ) -> Result<Js, String> {
        let Js::Arr(mut rows) = rows else { return Err("the chats are not a list".into()) };
        if rows.is_empty() {
            return Ok(Js::Arr(rows));
        }
        let filter =
            ProcessFilter { workspace_id: workspace.map(str::to_owned), ..Default::default() };
        let page = summaries_json(&self.database, &self.previews.rows, &filter, last_output);
        let page = page.map_err(|error| error.to_string())?;
        let entries = Js::parse(&page).ok_or("the chat list is not JSON")?.prop("entries");
        let entries: HashMap<String, &Js> =
            items(&entries).iter().map(|entry| (text(&entry.prop("id")), entry)).collect();
        for row in &mut rows {
            let id = text(&row.prop("processId"));
            let status = text(&row.prop("status"));
            let entry = entries.get(&id);
            let shown = |key: &str| entry.map_or(Js::Undef, |entry| entry.prop(key));
            let preview = if matches!(status.as_str(), "completed" | "failed" | "cancelled") {
                let at = |key: &str| text(&row.prop(key));
                let stamp = format!("{status}|{}|{}", at("endTime"), at("activityAt"));
                let finals = &self.previews.finals;
                let preview = final_reply_preview(&self.database, finals, &id, workspace, &stamp);
                preview.map_err(|error| error.to_string())?.map_or(Js::Undef, Js::Str)
            } else {
                shown("lastReplyPreview")
            };
            let lines = [
                ("lastReplyPreview", preview),
                ("liveStatus", shown("liveStatus")),
                ("lastOutputAt", shown("lastOutputAt")),
            ];
            for (key, line) in lines.into_iter().filter(|(_, line)| line.truthy()) {
                row.set(key, line);
            }
        }
        if rows.iter().any(|row| row.prop("status") == Js::str("running")) {
            return rule("chats.progress", Js::obj(vec![("rows", Js::Arr(rows))]));
        }
        Ok(Js::Arr(rows))
    }

    /// The artifacts each chat saved, newest first.
    fn with_artifacts(&self, workspace: &str, rows: Js) -> Js {
        let Js::Arr(mut rows) = rows else { return rows };
        if rows.is_empty() {
            return Js::Arr(rows);
        }
        let saved = match self.canvases.list_artifacts_unrepaired(workspace, None) {
            Ok(saved) => Json::Arr(saved),
            // The threads still list while the artifacts folder is away.
            Err(error) => {
                eprintln!("[coc-server] artifacts of {workspace} not listed: {}", error.message);
                return Js::Arr(rows);
            }
        };
        let saved = Js::parse(&saved.stringify()).unwrap_or(Js::Null);
        let mut by_chat: HashMap<String, Vec<Js>> = HashMap::new();
        for artifact in items(&saved) {
            let chat = text(&artifact.prop("processId"));
            if chat.is_empty() {
                continue;
            }
            let kind = match text(&artifact.prop("type")).as_str() {
                "code" if artifact.prop("language") == Js::str("svg") => "svg".to_owned(),
                kind => kind.to_owned(),
            };
            by_chat.entry(chat).or_default().push(Js::obj(vec![
                ("id", artifact.prop("id")),
                ("title", artifact.prop("title")),
                ("kind", Js::Str(kind)),
                ("updatedAt", artifact.prop("updatedAt")),
            ]));
        }
        for row in &mut rows {
            if let Some(artifacts) = by_chat.remove(&text(&row.prop("processId"))) {
                row.set("artifacts", Js::Arr(artifacts));
            }
        }
        Js::Arr(rows)
    }
}
