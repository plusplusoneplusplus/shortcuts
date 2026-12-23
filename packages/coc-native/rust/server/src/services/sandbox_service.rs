//! `coc.v1.SandboxService` reads answered by this front
//! (`COC_SERVICE_OWNER_SANDBOX_SERVICE=server`, which needs
//! `COC_STORE_OWNER_SQLITE=server`: the sandbox records and their chats are in
//! the chat database).
//!
//! Answered here:
//! - `ListSandboxes` without `origin`: the Admin overview of every sandbox
//!   on this machine. The records (`documents` collection `sandboxes`, Node
//!   writes each one through at once, so the file never lags its memory), their
//!   chats and the projects' names are read here; the rows are built by
//!   coc-native core's `host.overview`, as in Node. What only Node knows, whether
//!   it hosts sandboxes at all, the labels of the servers that use them and
//!   the last disk scan, is asked for with the `sandbox-context` query (coc's
//!   `createSandboxContextQuery` in `server/rpc/sandbox-service.ts`) on every call.
//! - `GetSandbox` with an id that is not one (`a sandbox id is required`) and
//!   `ListSandboxThreads` without a project id (`a project id is required`):
//!   Node checks those before anything else.
//!
//! Left to Node, decided from the request before any work:
//! - `ListSandboxes` with `origin` and `GetSandbox` with a well-formed id: a
//!   full sandbox carries its chats' live status lines and latest reply previews,
//!   which follow output still only in Node's memory, and its artifacts.
//! - `GetSandboxCapacity`: the machine's live state (prepare slots, reserved
//!   disk, load, Git sign-ins, the shared clone cache), and reading it also
//!   raises or clears Node's low-disk warning.
//! - `ListSandboxThreads` with a project: remote servers' threads come over
//!   Node's peer connections, with live fields of the local ones.
//! - Every write (create, update, delete, pull requests, the thread writes).
//!
//! Until Node has opened the chat database every call is left to Node. A
//! failure here (the database, a damaged record, the query to Node) is an
//! error, never a decline; Node itself reads a sandbox's chats as none when
//! the database fails, this front answers the failure.
//!
//! The Node implementation is coc's `server/rpc/sandbox-service.ts` over
//! `server/sandboxes/sandbox-service.ts` (`overview`) and
//! `sandbox-messages.ts` (`sandboxOverviewMessage`).

use coc_base::store_owner::StoreId;
use std::collections::{BTreeSet, HashMap};

use coc_api::v1::{
    GetSandboxRequest, GetSandboxResponse, ListSandboxThreadsRequest, ListSandboxThreadsResponse,
    ListSandboxesRequest, ListSandboxesResponse, Sandbox, SandboxArtifact, SandboxChat,
    SandboxPullRequest, SandboxStartup, SandboxStartupStep,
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
use prost_types::Timestamp;
use serde::Deserialize;
use serde_json::{json, Value};

use super::{failed, node_query_failed, Answer, Code, ConnectError, Registry, ServiceContext};
use crate::chat_database::ChatDatabase;
use crate::rpc::{query, Upstream};

pub const SERVICE: &str = "SandboxService";

/// The start refuses this service unless this process owns the chat database.
pub const STORES: &[StoreId] = &[StoreId::Sqlite];
pub const LIST_SANDBOXES: &str = "coc.v1.SandboxService/ListSandboxes";
pub const GET_SANDBOX: &str = "coc.v1.SandboxService/GetSandbox";
pub const LIST_SANDBOX_THREADS: &str = "coc.v1.SandboxService/ListSandboxThreads";

/// Node's query for what only it knows (`server/front-events.ts`).
const CONTEXT_QUERY: &str = "sandbox-context";
/// The `documents` collection and workspace of the sandbox records.
const COLLECTION: &str = "sandboxes";
const RECORDS_KEY: &str = "_server";
const NO_HOST: &str = "This server does not host sandboxes";

pub fn register(registry: &mut Registry, context: &ServiceContext) {
    // lib.rs's `WRITERS` refuses to start this service without its store.
    let Some(chats) = context.stores.chats.clone() else { return };
    let node = context.node.clone();
    registry.register_unary(LIST_SANDBOXES, move |request: ListSandboxesRequest| {
        list_sandboxes(chats.clone(), node.clone(), request)
    });
    registry.register_unary(GET_SANDBOX, |request: GetSandboxRequest| async move {
        if !is_sandbox_id(&request.id) {
            return Err(invalid("a sandbox id is required"));
        }
        Err::<GetSandboxResponse, _>(Answer::Decline)
    });
    registry.register_unary(LIST_SANDBOX_THREADS, |request: ListSandboxThreadsRequest| async move {
        if request.project_id.is_empty() {
            return Err(invalid("a project id is required"));
        }
        Err::<ListSandboxThreadsResponse, _>(Answer::Decline)
    });
}

fn invalid(message: &str) -> Answer {
    ConnectError::new(Code::InvalidArgument, message).into()
}

/// `/^[A-Za-z0-9]+$/`, Node's `sandboxId`.
fn is_sandbox_id(id: &str) -> bool {
    !id.is_empty() && id.bytes().all(|b| b.is_ascii_alphanumeric())
}

/// What Node answers to `sandbox-context`.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Context {
    /// Whether this server made its sandbox host (it has a data folder and a
    /// chat store); without one every SandboxService call is `unavailable`.
    host: bool,
    /// The labels of the asked servers that have one.
    #[serde(default)]
    server_labels: HashMap<String, Value>,
    /// The last disk scan, by sandbox id.
    #[serde(default)]
    measurements: HashMap<String, Measurement>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Measurement {
    measured_at: Value,
    size_bytes: Option<f64>,
}

impl Context {
    async fn ask(node: &Upstream, servers: &BTreeSet<String>) -> Result<Self, Answer> {
        let answer = query(node, CONTEXT_QUERY, &json!({ "servers": servers }))
            .await
            .map_err(|error| node_query_failed("asking Node for the sandboxes' context", error))?;
        serde_json::from_value(answer)
            .map_err(|error| failed("reading Node's sandbox context", error))
    }
}

async fn list_sandboxes(
    chats: ChatDatabase,
    node: Upstream,
    request: ListSandboxesRequest,
) -> Result<ListSandboxesResponse, Answer> {
    // One origin's sandboxes in full carry live chat lines only Node has.
    if !request.origin.is_empty() {
        return Err(Answer::Decline);
    }
    let (Some(database), Some(data_dir)) = (chats.get(), chats.data_dir()) else {
        return Err(Answer::Decline);
    };
    let read = database.clone();
    let records = blocking(move || read_records(&read)).await;
    let servers = records.as_ref().map(|records| servers_of(records)).unwrap_or_default();
    // Node refuses before it reads anything when it has no sandbox host.
    let context = Context::ask(&node, &servers).await?;
    if !context.host {
        return Err(ConnectError::new(Code::Unavailable, NO_HOST).into());
    }
    let records = records.map_err(|error| failed("reading the sandboxes", error))?;
    let data_dir = data_dir.to_string_lossy().into_owned();
    let rows = blocking(move || overview(&database, &data_dir, records, &context))
        .await
        .and_then(|rows| rows)
        .map_err(|error| failed("reading the sandboxes", error))?;
    Ok(ListSandboxesResponse { sandboxes: rows })
}

async fn blocking<T: Send + 'static>(
    work: impl FnOnce() -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    tokio::task::spawn_blocking(work).await.map_err(|error| error.to_string())?
}

/// The sandboxes that still exist (not removed, parked included), in store
/// order: the sandbox manager's `list()`.
fn read_records(database: &Database) -> Result<Vec<Js>, String> {
    let documents = Documents::new(database.clone(), COLLECTION).map_err(|e| e.to_string())?;
    let rows = documents.list(RECORDS_KEY).map_err(|e| e.to_string())?;
    let mut records = Vec::with_capacity(rows.len());
    for (id, text) in rows {
        let record = Js::parse(&text).ok_or_else(|| format!("the record of {id} is not JSON"))?;
        if record.prop("status") != Js::str("removed") {
            records.push(record);
        }
    }
    Ok(records)
}

/// The servers whose label a row shows: those of sandboxes made for another server.
fn servers_of(records: &[Js]) -> BTreeSet<String> {
    let remote = records.iter().filter(|record| !record.prop("local").truthy());
    remote.filter_map(|record| match record.prop("origin").prop("server") {
        Js::Str(server) if !server.is_empty() => Some(server),
        _ => None,
    })
    .collect()
}

/// `SandboxService.overview()` and `sandboxOverviewMessage`.
fn overview(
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
            let label = context.server_labels.get(&server.js_string());
            entry.push(("serverLabel", label.map_or(Js::Undef, Js::from_value)));
        }
        sandboxes.push(Js::obj(entry));
    }
    // As the addon gets it: JSON text, so an undefined value is no key.
    let args = Js::obj(vec![("sandboxes", Js::Arr(sandboxes))]);
    let args = args.stringify().and_then(|text| Js::parse(&text)).unwrap_or(Js::Null);
    let rows = coc_native_core::sandboxes::run_ready("host.overview", &args, &Js::obj(vec![]), &NoHost)
        .ok_or("the overview had to wait")?
        .map_err(|error| error.message)?;
    let Js::Arr(rows) = rows else { return Err("the overview is not a list".into()) };
    Ok(rows.iter().map(|row| overview_message(row, context)).collect())
}

/// `host.overview` calls nothing on its host.
struct NoHost;

impl Host for NoHost {
    fn call<'a>(&'a self, op: &'a str, _args: Vec<Js>) -> HostFuture<'a> {
        Box::pin(async move { Err(ToolError::new(format!("no host operation {op} here"))) })
    }
}

/// A sandbox's chats as `chatFact` makes them from its stored processes
/// (`getAllProcesses({ workspaceId, exclude: ['conversation', 'toolCalls'] })`).
fn chat_facts(database: &Database, workspace: &Js) -> Result<Js, String> {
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
    Ok(Js::Arr(processes.iter().map(chat_fact).collect()))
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
                .map(|q| Js::obj(vec![("batchId", q.prop("batchId")), ("detached", q.prop("detached"))]))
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
        Some(bytes) => return Err(format!("the measured size of {id}, {bytes}, is not an integer")),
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

/// `STATE[status]`: removed and unknown states are unspecified.
fn state(status: &Js) -> i32 {
    match status {
        Js::Str(status) => match status.as_str() {
            "preparing" => 1,
            "ready" => 2,
            "failed" => 3,
            "parked" => 4,
            _ => 0,
        },
        _ => 0,
    }
}

/// `sandboxChatMessage`.
fn chat_message(chat: &Js) -> SandboxChat {
    let questions = count(&chat.prop("pendingAskUserCount"));
    SandboxChat {
        chat_id: text(&chat.prop("processId")),
        title: text(&chat.prop("title")),
        status: text(&chat.prop("status")),
        waiting_on_you: questions > 0,
        parent_chat_id: text(&chat.prop("parentProcessId")),
        activity_at: time(&chat.prop("activityAt")),
        prompt_preview: text(&chat.prop("promptPreview")),
        end_time: time(&chat.prop("endTime")),
        pending_questions: questions,
        pending_question_batch: text(&chat.prop("pendingAskUserBatchId")),
        open_decisions: count(&chat.prop("openDecisionCount")),
        last_reply_preview: text(&chat.prop("lastReplyPreview")),
        live_status: text(&chat.prop("liveStatus")),
        last_output_at: time(&chat.prop("lastOutputAt")),
        resolved_at: time(&chat.prop("resolvedAt")),
        restart_resume_at: time(&chat.prop("restartResumeAt")),
        usage_limit_retry_at: time(&chat.prop("usageLimitRetryAt")),
        usage_limit_provider: text(&chat.prop("usageLimitProvider")),
        needs_you_note: text(&chat.prop("needsYouNote")),
        artifacts: items(&chat.prop("artifacts"))
            .iter()
            .map(|a| SandboxArtifact {
                id: text(&a.prop("id")),
                title: text(&a.prop("title")),
                kind: text(&a.prop("kind")),
                updated_at: time(&a.prop("updatedAt")),
            })
            .collect(),
        started_at: time(&chat.prop("startedAt")),
        ..Default::default()
    }
}

/// `startupMessage`: none without timings; `Err` names a time that is not a
/// number, which Node fails on too.
fn startup(value: &Js) -> Result<Option<SandboxStartup>, String> {
    if !value.truthy() {
        return Ok(None);
    }
    let Js::Arr(steps) = value.prop("steps") else {
        return Err("the startup steps".into());
    };
    let steps = steps
        .iter()
        .map(|step| {
            Ok(SandboxStartupStep {
                step: text(&step.prop("step")),
                repo: text(&step.prop("repo")),
                duration_ms: rounded(step.prop("ms").to_number()).ok_or("a startup step's time")?,
                failed: step.prop("failed") == Js::Bool(true),
            })
        })
        .collect::<Result<_, String>>()?;
    let total_ms = bytes(&value.prop("totalMs")).ok_or("the startup's total time")?;
    Ok(Some(SandboxStartup { steps, total_ms }))
}

/// `BigInt(Math.max(0, Math.round(n ?? 0)))`; `None` where `BigInt` throws.
fn bytes(value: &Js) -> Option<i64> {
    rounded(if value.is_nullish() { 0.0 } else { value.to_number() })
}

/// `BigInt(Math.max(0, Math.round(n)))`.
fn rounded(n: f64) -> Option<i64> {
    let n = (n + 0.5).floor();
    (!n.is_nan()).then(|| n.max(0.0) as i64)
}

/// A string field: the text, or empty for anything else.
fn text(value: &Js) -> String {
    match value {
        Js::Str(text) => text.clone(),
        _ => String::new(),
    }
}

/// An int32 count (`n ?? 0`).
fn count(value: &Js) -> i32 {
    match value {
        Js::Num(n) => *n as i32,
        _ => 0,
    }
}

fn items(value: &Js) -> &[Js] {
    match value {
        Js::Arr(items) => items,
        _ => &[],
    }
}

/// `time()`: the parsed date as a Timestamp, none when it is not one.
fn time(value: &Js) -> Option<Timestamp> {
    let Js::Str(text) = value else { return None };
    let ms = date_parse(text);
    if !ms.is_finite() {
        return None;
    }
    let seconds = (ms / 1000.0).floor();
    Some(Timestamp { seconds: seconds as i64, nanos: ((ms - seconds * 1000.0) * 1e6) as i32 })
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
        assert_eq!(revive(&Js::str("2026-01-02T03:04:05.067Z")), Js::str("2026-01-02T03:04:05.067Z"));
        assert_eq!(revive(&Js::str("2026-01-02T03:04:05Z")), Js::str("2026-01-02T03:04:05.000Z"));
        assert_eq!(revive(&Js::Null), Js::str("1970-01-01T00:00:00.000Z"));
        assert_eq!(revive(&Js::Num(1.9)), Js::str("1970-01-01T00:00:00.001Z"));
        assert_eq!(revive(&Js::Undef), Js::Null);
        assert_eq!(revive(&Js::str("soon")), Js::Null);
    }

    #[test]
    fn sizes_round_as_math_round_and_never_go_below_zero() {
        assert_eq!(bytes(&Js::Undef), Some(0));
        assert_eq!(bytes(&Js::Null), Some(0));
        assert_eq!(bytes(&Js::Num(2.5)), Some(3));
        assert_eq!(bytes(&Js::Num(-2.5)), Some(0));
        assert_eq!(bytes(&Js::str("7")), Some(7));
        assert_eq!(bytes(&Js::str("x")), None);
    }

    #[test]
    fn times_are_timestamps_with_positive_nanos() {
        let at = time(&Js::str("1969-12-31T23:59:59.500Z")).unwrap();
        assert_eq!((at.seconds, at.nanos), (-1, 500_000_000));
        assert_eq!(time(&Js::str("")), None);
        assert_eq!(time(&Js::Num(5.0)), None);
    }
}
