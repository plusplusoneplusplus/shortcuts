//! `coc.v1.SandboxService` reads answered by this front
//! (`COC_SERVICE_OWNER_SANDBOX_SERVICE=server`, which needs
//! `COC_STORE_OWNER_SQLITE=server`: the sandbox records and their chats are in
//! the chat database).
//!
//! Answered here:
//! - `ListSandboxes` without `origin`: the Admin overview of every sandbox
//!   on this machine. The records (`documents` collection `sandboxes`, written
//!   through at once by whoever changes one), their chats and the projects'
//!   names are read here; the rows are built by coc-native core's
//!   `host.overview`, as in Node.
//! - `ListSandboxes` with `origin` and `GetSandbox`: full sandboxes
//!   (`sandbox_reads`).
//! - `GetSandbox` with `close_check` and `GetSandboxCapacity`, when this
//!   process also owns the sandboxes (`COC_STORE_OWNER_SANDBOXES=server`).
//! - `CreateSandbox`, `UpdateSandbox` and `DeleteSandbox`, on the same
//!   condition (`sandbox_writes`).
//! - `CreateSandboxPullRequests` and `ApplySandboxThread`, on the same
//!   condition (`sandbox_results`).
//! - `CreateSandboxThread` and `RestartSandboxThread`, on the same condition
//!   (`sandbox_thread_starts`).
//! - `ListSandboxThreads` and `DeleteSandboxThread`, on the same condition
//!   (`sandbox_threads`). Without a project id a list is refused here in any case.
//!
//! What only Node knows is asked for on every call, with the `sandbox-context`
//! query (coc's `createSandboxContextQuery` in `server/rpc/sandbox-service.ts`):
//! whether it has a sandbox host and hosts for other servers, the labels of
//! the servers that use them, the last disk scan and when each streaming chat
//! last wrote.
//!
//! Left to Node, decided from the request and the switches before any work:
//! - `GetSandbox` with `close_check`, `GetSandboxCapacity` and the writes above
//!   while Node owns the sandboxes: they need its engine.
//! - `CreateSandbox` with a first chat while Node owns the chat queues
//!   (`COC_STORE_OWNER_QUEUE`), or with a plugin snapshot that is not JSON.
//!
//! Until Node has opened the chat database every call is left to Node. A
//! failure here (the database, a damaged record, the query to Node) is an
//! error, never a decline; Node itself reads a sandbox's chats as none when
//! the database fails, this front answers the failure.
//!
//! The Node implementation is coc's `server/rpc/sandbox-service.ts` over
//! `server/sandboxes/sandbox-service.ts`.

use coc_base::store_owner::StoreId;
use std::collections::{BTreeSet, HashMap, HashSet};
use std::sync::Arc;

use coc_api::v1::{
    ApplySandboxThreadRequest, CreateSandboxPullRequestsRequest, CreateSandboxRequest,
    CreateSandboxThreadRequest, DeleteSandboxRequest, DeleteSandboxThreadRequest,
    GetSandboxCapacityRequest, GetSandboxRequest, ListSandboxThreadsRequest, ListSandboxesRequest,
    ListSandboxesResponse, RestartSandboxThreadRequest, Sandbox, SandboxPullRequest,
    UpdateSandboxRequest,
};
use coc_native_core::llm_tools::{Host, HostFuture, ToolError};
use coc_native_core::ralph::json::Js;
use coc_native_core::repo_groups::file::read as read_group;
use coc_native_core::repo_groups::values::date_parse;
use coc_native_core::schedules::iso_from_ms;
use coc_native_core::shared_git::pull_requests::parse_url;
use coc_native_core::sqlite::process_reads::ProcessFilter;
use coc_native_core::sqlite::Database;
use coc_native_core::store::documents::Documents;
use coc_native_core::store::process_ops::get_all_processes_json;
use coc_native_core::thread_moves::halts::cut_off;
use serde::Deserialize;
use serde_json::{json, Value};

use super::chat_queue::ChatQueue;
use super::chat_reads::ChatReads;
use super::chat_send::Sends;
use super::sandbox_messages::{bytes, chat_message, items, startup, state, text, time};
use super::sandbox_reads::Reads;
use super::sandbox_thread_asks::ThreadStarts;
use super::{
    failed, node_query_failed, thread_moves, Answer, Code, ConnectError, Registry, ServiceContext,
};
use crate::rpc::{query, Upstream};
use crate::sandboxes::{COLLECTION, RECORDS_KEY};

pub const SERVICE: &str = "SandboxService";

/// The start refuses this service unless this process owns the chat database.
pub const STORES: &[StoreId] = &[StoreId::Sqlite];
pub const LIST_SANDBOXES: &str = "coc.v1.SandboxService/ListSandboxes";
pub const GET_SANDBOX: &str = "coc.v1.SandboxService/GetSandbox";
pub const CREATE_SANDBOX: &str = "coc.v1.SandboxService/CreateSandbox";
pub const UPDATE_SANDBOX: &str = "coc.v1.SandboxService/UpdateSandbox";
pub const DELETE_SANDBOX: &str = "coc.v1.SandboxService/DeleteSandbox";
pub const CREATE_PULL_REQUESTS: &str = "coc.v1.SandboxService/CreateSandboxPullRequests";
pub const APPLY_THREAD: &str = "coc.v1.SandboxService/ApplySandboxThread";
pub const GET_CAPACITY: &str = "coc.v1.SandboxService/GetSandboxCapacity";
pub const CREATE_THREAD: &str = "coc.v1.SandboxService/CreateSandboxThread";
const RESTART_THREAD: &str = "coc.v1.SandboxService/RestartSandboxThread";
const LIST_SANDBOX_THREADS: &str = "coc.v1.SandboxService/ListSandboxThreads";
pub const DELETE_SANDBOX_THREAD: &str = "coc.v1.SandboxService/DeleteSandboxThread";

/// Node's query for what only it knows (`server/front-events.ts`).
const CONTEXT_QUERY: &str = "sandbox-context";
pub const NO_HOST: &str = "This server does not host sandboxes";

pub fn register(registry: &mut Registry, context: &ServiceContext) {
    // lib.rs's `WRITERS` refuses to start this service without its store.
    let Some(chats) = context.stores.chats.clone() else { return };
    let node = context.node.clone();
    let mut reads = Reads::new(chats.clone(), node.clone(), context.stores.sandboxes.clone());
    reads.starts = context.stores.thread_starts.clone();
    reads.prepared = reads.starts.as_ref().map(ThreadStarts::prepared);
    let of_origin = reads.clone();
    registry.register_unary(LIST_SANDBOXES, move |request: ListSandboxesRequest| {
        let reads = of_origin.clone();
        async move {
            if request.origin.is_empty() {
                return list_sandboxes(reads).await;
            }
            reads.of_origin(request.origin).await
        }
    });
    let one = reads.clone();
    registry.register_unary(GET_SANDBOX, move |request: GetSandboxRequest| {
        let reads = one.clone();
        async move {
            if !is_sandbox_id(&request.id) {
                return Err(invalid("a sandbox id is required"));
            }
            reads.get(request).await
        }
    });
    let transforms = &context.stores.transforms;
    let queue = context.stores.queue.clone().map(|queues| {
        let reads = ChatReads::new(reads.chats.clone(), reads.node.clone(), transforms.clone());
        Arc::new(ChatQueue { reads, queues, sends: Sends::default(), delivery: None })
    });
    let writes = reads.clone();
    registry.register_unary(CREATE_SANDBOX, move |request: CreateSandboxRequest| {
        writes.clone().create(request, queue.clone())
    });
    let writes = reads.clone();
    registry.register_unary(UPDATE_SANDBOX, move |request: UpdateSandboxRequest| {
        writes.clone().update(request)
    });
    let writes = reads.clone();
    registry.register_unary(DELETE_SANDBOX, move |request: DeleteSandboxRequest| {
        writes.clone().delete(request)
    });
    let writes = reads.clone();
    registry.register_unary(
        CREATE_PULL_REQUESTS,
        move |request: CreateSandboxPullRequestsRequest| {
            writes.clone().create_pull_requests(request)
        },
    );
    let writes = reads.clone();
    registry.register_unary(APPLY_THREAD, move |request: ApplySandboxThreadRequest| {
        writes.clone().apply_thread(request)
    });
    let threads = reads.clone();
    registry.register_unary(CREATE_THREAD, move |request: CreateSandboxThreadRequest| {
        threads.clone().create_thread(request)
    });
    let threads = reads.clone();
    registry.register_unary(RESTART_THREAD, move |request: RestartSandboxThreadRequest| {
        threads.clone().restart_thread(request)
    });
    let threads = reads.clone();
    registry.register_unary(LIST_SANDBOX_THREADS, move |request: ListSandboxThreadsRequest| {
        threads.clone().list_threads(request)
    });
    let threads = reads.clone();
    registry.register_unary(DELETE_SANDBOX_THREAD, move |request: DeleteSandboxThreadRequest| {
        threads.clone().delete_thread(request)
    });
    if let Some(moves) = &context.stores.thread_moves {
        thread_moves::register(registry, moves);
    }
    registry.register_unary(GET_CAPACITY, move |_: GetSandboxCapacityRequest| {
        let reads = reads.clone();
        async move { reads.capacity().await }
    });
}

pub fn invalid(message: &str) -> Answer {
    ConnectError::new(Code::InvalidArgument, message).into()
}

/// `/^[A-Za-z0-9]+$/`, Node's `sandboxId`.
pub fn is_sandbox_id(id: &str) -> bool {
    !id.is_empty() && id.bytes().all(|b| b.is_ascii_alphanumeric())
}

/// What Node answers to `sandbox-context`.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Context {
    /// Whether this server made its sandbox host (it has a data folder and a
    /// chat store); without one every SandboxService call is `unavailable`.
    pub host: bool,
    /// Whether it makes sandboxes for other servers.
    #[serde(default)]
    pub enabled: bool,
    /// When each streaming chat last produced output, by chat id.
    #[serde(default)]
    pub last_output: HashMap<String, String>,
    /// The labels of the asked servers that have one.
    #[serde(default)]
    server_labels: HashMap<String, Value>,
    /// The last disk scan, by sandbox id: Node's, unless this process owns
    /// the sandboxes.
    #[serde(default)]
    pub measurements: HashMap<String, Measurement>,
    /// Told while this process owns the sandboxes.
    checks: Option<Checks>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Measurement {
    pub measured_at: Value,
    pub size_bytes: Option<f64>,
}

/// The settings of the regular checks ([`crate::sandbox_checks`]).
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Checks {
    pub idle_days: f64,
    pub disk_warnings: bool,
    pub min_free_bytes: f64,
    pub max_sandbox_bytes: f64,
    pub host_name: String,
}

impl Context {
    pub fn checks(&self) -> Result<&Checks, Answer> {
        self.checks.as_ref().ok_or_else(|| {
            failed("reading Node's sandbox context", "the settings of the checks are missing")
        })
    }

    /// Refused, as in Node, on a server without a sandbox host.
    pub async fn ask(node: &Upstream, servers: &BTreeSet<String>) -> Result<Self, Answer> {
        let answer = query(node, CONTEXT_QUERY, &json!({ "servers": servers }))
            .await
            .map_err(|error| node_query_failed("asking Node for the sandboxes' context", error))?;
        let context: Self = serde_json::from_value(answer)
            .map_err(|error| failed("reading Node's sandbox context", error))?;
        if !context.host {
            return Err(ConnectError::new(Code::Unavailable, NO_HOST).into());
        }
        Ok(context)
    }
}

pub async fn list_sandboxes(reads: Reads) -> Result<ListSandboxesResponse, Answer> {
    let (Some(database), Some(data_dir)) = (reads.chats.get(), reads.chats.data_dir()) else {
        return Err(Answer::Decline);
    };
    let read = database.clone();
    let records = blocking(move || read_records(&read)).await;
    let servers = records.as_ref().map(|records| servers_of(records)).unwrap_or_default();
    // Node refuses before it reads anything when it has no sandbox host.
    let mut context = Context::ask(&reads.node, &servers).await?;
    if let Some(sandboxes) = &reads.sandboxes {
        context.measurements = sandboxes.disk().measurements();
    }
    let records = records.map_err(|error| failed("reading the sandboxes", error))?;
    let data_dir = data_dir.to_string_lossy().into_owned();
    let rows = blocking(move || overview(&database, &data_dir, records, &context))
        .await
        .and_then(|rows| rows)
        .map_err(|error| failed("reading the sandboxes", error))?;
    Ok(ListSandboxesResponse { sandboxes: rows })
}

pub async fn blocking<T: Send + 'static>(
    work: impl FnOnce() -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    tokio::task::spawn_blocking(work).await.map_err(|error| error.to_string())?
}

/// The sandboxes that still exist (not removed, parked included), in store
/// order: the sandbox manager's `list()`.
pub fn read_records(database: &Database) -> Result<Vec<Js>, String> {
    let mut records = read_all_records(database)?;
    records.retain(|record| record.prop("status") != Js::str("removed"));
    Ok(records)
}

/// Those of removed sandboxes too, whose chats keep their history.
pub fn read_all_records(database: &Database) -> Result<Vec<Js>, String> {
    let documents = Documents::new(database.clone(), COLLECTION).map_err(|e| e.to_string())?;
    let rows = documents.list(RECORDS_KEY).map_err(|e| e.to_string())?;
    let mut records = Vec::with_capacity(rows.len());
    for (id, text) in rows {
        records.push(Js::parse(&text).ok_or_else(|| format!("the record of {id} is not JSON"))?);
    }
    Ok(records)
}

/// The servers whose label a row shows: those of sandboxes made for another server.
pub fn servers_of(records: &[Js]) -> BTreeSet<String> {
    let remote = records.iter().filter(|record| !record.prop("local").truthy());
    remote
        .filter_map(|record| match record.prop("origin").prop("server") {
            Js::Str(server) if !server.is_empty() => Some(server),
            _ => None,
        })
        .collect()
}

/// `SandboxService.overview()` and `sandboxOverviewMessage`.
pub fn overview(
    database: &Database,
    data_dir: &str,
    records: Vec<Js>,
    context: &Context,
) -> Result<Result<Vec<Sandbox>, String>, String> {
    let mut sandboxes = Vec::with_capacity(records.len());
    for record in records {
        let chats = chat_facts(database, &record.prop("workspaceId"))?;
        let origin = record.prop("origin");
        let local = record.prop("local").truthy();
        let mut entry = vec![("record", record.clone()), ("chats", chats)];
        let project = origin.prop("project");
        if local && project.truthy() {
            let name = read_group(data_dir, &project.js_string(), false)
                .map_or(Js::Undef, |group| group.prop("name"));
            entry.push(("projectName", name));
        }
        let server = origin.prop("server");
        if !local && server.truthy() {
            // A label saved here for that server, else the name it gave.
            let label = context.server_labels.get(&server.js_string());
            let label = label.map_or_else(|| origin.prop("label"), Js::from_value);
            entry.push(("serverLabel", Some(label).filter(Js::truthy).unwrap_or(Js::Undef)));
        }
        sandboxes.push(Js::obj(entry));
    }
    // As the addon gets it: JSON text, so an undefined value is no key.
    let args = Js::obj(vec![("sandboxes", Js::Arr(sandboxes))]);
    let args = args.stringify().and_then(|text| Js::parse(&text)).unwrap_or(Js::Null);
    let rows =
        coc_native_core::sandboxes::run_ready("host.overview", &args, &Js::obj(vec![]), &NoHost)
            .ok_or("the overview had to wait")?
            .map_err(|error| error.message)?;
    let Js::Arr(rows) = rows else { return Err("the overview is not a list".into()) };
    Ok(rows.iter().map(|row| overview_message(row, context)).collect())
}

/// `host.overview` calls nothing on its host.
pub struct NoHost;

impl Host for NoHost {
    fn call<'a>(&'a self, op: &'a str, _args: Vec<Js>) -> HostFuture<'a> {
        Box::pin(async move { Err(ToolError::new(format!("no host operation {op} here"))) })
    }
}

/// A sandbox's chats as `chatFact` makes them from its stored processes
/// (`getAllProcesses({ workspaceId, exclude: ['conversation', 'toolCalls'] })`).
pub fn chat_facts(database: &Database, workspace: &Js) -> Result<Js, String> {
    let workspace_id = match workspace {
        Js::Str(id) => Some(id.clone()),
        // `workspaceId: undefined` reads every chat, as in Node.
        Js::Undef | Js::Null => None,
        // The addon refuses it, and Node reads that as no chats.
        _ => return Ok(Js::Arr(vec![])),
    };
    let filter = ProcessFilter { workspace_id, exclude_conversation: true, ..Default::default() };
    let text = get_all_processes_json(database, &filter, true).map_err(|e| e.to_string())?;
    let Some(Js::Arr(processes)) = Js::parse(&text) else {
        return Err("the stored chats are not a JSON list".into());
    };
    let halted = match &workspace {
        Js::Str(id) => cut_off(database, id)?,
        _ => HashSet::new(),
    };
    let facts = processes.iter().map(|process| {
        let mut fact = chat_fact(process);
        // It goes on by itself, wherever the move ends.
        if halted.contains(&process.prop("id").js_string()) {
            fact.set("status", Js::str("queued"));
            fact.set("endTime", Js::Undef);
        }
        fact
    });
    Ok(Js::Arr(facts.collect()))
}

/// `chatFact(reviveProcess(process))`, as JSON gets it: the times as
/// `Date#toJSON` writes them.
fn chat_fact(process: &Js) -> Js {
    let date = |key: &str| match process.get(key) {
        Some(value) => revive(value),
        None => Js::Undef,
    };
    let pending = match process.prop("pendingAskUser") {
        Js::Arr(questions) => Js::Arr(
            questions
                .iter()
                .map(|q| {
                    Js::obj(vec![("batchId", q.prop("batchId")), ("detached", q.prop("detached"))])
                })
                .collect(),
        ),
        _ => Js::Undef,
    };
    let decisions = match process.prop("decisions") {
        Js::Arr(decisions) => Js::Arr(
            decisions
                .iter()
                .map(|d| {
                    Js::obj(vec![
                        ("state", d.prop("state")),
                        ("kind", d.prop("kind")),
                        ("question", d.prop("question")),
                    ])
                })
                .collect(),
        ),
        _ => Js::Undef,
    };
    let metadata = process.prop("metadata");
    Js::obj(vec![
        ("id", process.prop("id")),
        ("title", process.prop("title")),
        ("customTitle", process.prop("customTitle")),
        ("status", process.prop("status")),
        ("promptPreview", process.prop("promptPreview")),
        ("parentProcessId", process.prop("parentProcessId")),
        ("lastEventAt", date("lastEventAt")),
        // `reviveProcess` always makes a Date of it, also of nothing.
        ("startTime", revive(&process.prop("startTime"))),
        ("endTime", date("endTime")),
        ("pendingAskUser", pending),
        ("decisions", decisions),
        ("pendingMessages", process.prop("pendingMessages")),
        (
            "metadata",
            Js::obj(vec![
                ("threadResolution", metadata.prop("threadResolution")),
                ("restartedAs", metadata.prop("restartedAs")),
                ("restartResume", metadata.prop("restartResume")),
                ("usageLimitRetry", metadata.prop("usageLimitRetry")),
            ]),
        ),
    ])
}

/// `new Date(value).toJSON()`: ISO text, or null for an invalid date.
fn revive(value: &Js) -> Js {
    let ms = match value {
        Js::Null => 0.0,
        Js::Bool(b) => f64::from(u8::from(*b)),
        Js::Num(n) => *n,
        Js::Str(text) => date_parse(text),
        _ => f64::NAN,
    };
    iso_from_ms(ms).map_or(Js::Null, Js::Str)
}

/// `sandboxOverviewMessage` of a row with Node's disk scan merged in.
fn overview_message(row: &Js, context: &Context) -> Result<Sandbox, String> {
    let id = text(&row.prop("id"));
    let measurement = context.measurements.get(&id);
    let used_by = row.prop("usedBy");
    let measured_size_bytes = match measurement.and_then(|m| m.size_bytes) {
        Some(bytes) if bytes.fract() == 0.0 && bytes.is_finite() => Some(bytes as i64),
        Some(bytes) => {
            return Err(format!("the measured size of {id}, {bytes}, is not an integer"))
        }
        None => None,
    };
    let names = |value: Js| items(&value).iter().map(text).collect();
    let pull_requests = items(&row.prop("pullRequests"))
        .iter()
        .map(|pr| {
            let url = text(&pr.prop("url"));
            let number = parse_url(&url).map_or(0, |pr| pr.number as i64);
            SandboxPullRequest { repo: text(&pr.prop("name")), url, number, ..Default::default() }
        })
        .collect();
    Ok(Sandbox {
        id: id.clone(),
        title: text(&row.prop("title")),
        state: state(&row.prop("status")),
        branch: text(&row.prop("branch")),
        repos: names(row.prop("repos")),
        available_repos: names(row.prop("availableRepos")),
        local: used_by.prop("local") == Js::Bool(true),
        server_id: text(&used_by.prop("server")),
        server_label: text(&used_by.prop("serverLabel")),
        project_id: text(&used_by.prop("projectId")),
        project_name: text(&used_by.prop("projectName")),
        chats: items(&row.prop("chats")).iter().map(chat_message).collect(),
        pull_requests,
        size_bytes: bytes(&row.prop("sizeBytes")).ok_or_else(|| format!("the size of {id}"))?,
        measured_size_bytes,
        measured_at: measurement.and_then(|m| time(&Js::from_value(&m.measured_at))),
        created_at: time(&row.prop("createdAt")),
        activity_at: time(&row.prop("activityAt")),
        parked_at: time(&row.prop("parkedAt")),
        error: text(&row.prop("error")),
        startup: startup(&row.prop("startup")).map_err(|what| format!("{what} of {id}"))?,
        ..Default::default()
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sandbox_ids_are_letters_and_digits() {
        assert!(is_sandbox_id("abc123XYZ"));
        for id in ["", "../x", "a-b", "a b", "é"] {
            assert!(!is_sandbox_id(id), "{id}");
        }
    }

    #[test]
    fn dates_revive_as_date_to_json_writes_them() {
        assert_eq!(
            revive(&Js::str("2026-01-02T03:04:05.067Z")),
            Js::str("2026-01-02T03:04:05.067Z")
        );
        assert_eq!(revive(&Js::str("2026-01-02T03:04:05Z")), Js::str("2026-01-02T03:04:05.000Z"));
        assert_eq!(revive(&Js::Null), Js::str("1970-01-01T00:00:00.000Z"));
        assert_eq!(revive(&Js::Num(1.9)), Js::str("1970-01-01T00:00:00.001Z"));
        assert_eq!(revive(&Js::Undef), Js::Null);
        assert_eq!(revive(&Js::str("soon")), Js::Null);
    }
}
