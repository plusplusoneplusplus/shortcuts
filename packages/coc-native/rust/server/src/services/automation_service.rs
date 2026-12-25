//! `coc.v1.AutomationService` methods answered by this front: list, get,
//! create, update and delete of schedules, which are the files of the
//! `schedules` store, and a schedule's runs and the dream cards
//! (`dream_cards`) when this front owns the chat database (`sqlite`). Running
//! a schedule by hand and its repo events need `schedule_runs` too, and a
//! chat's own automations their timers (`chat_automations`). `ralph_runs` has
//! the Ralph sessions. A better prompt for a draft is asked for here when this
//! front starts the agents' tools (`transforms`).
//!
//! The Node implementation is coc's `server/rpc/automation-service.ts` over
//! `server/schedule/schedule-manager.ts`; checks run in its order and with
//! its texts. What the files do not say, such as which schedules run now,
//! comes from `schedule_runs` when that is this front's and from Node
//! otherwise (`schedule-context`). After a change `schedule-changed` has the
//! schedule read again and the open pages updated.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::Path;
use std::sync::Arc;
use std::time::Duration;

use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use coc_api::v1::automation_trigger::Kind;
use coc_api::v1::{
    ApiTrigger, Automation, AutomationAction, AutomationActionKind, AutomationChatPolicy,
    AutomationRun, AutomationRunStatus, AutomationSource, AutomationState, AutomationTrigger,
    CheckCronExpressionRequest, CheckCronExpressionResponse, CreateAutomationRequest, CreateAutomationResponse, CronTrigger, DeleteAutomationRequest,
    DeleteAutomationResponse, GetAutomationRequest, GetAutomationResponse,
    ListAutomationRunsRequest, ListAutomationRunsResponse, ListAutomationsRequest,
    ListAutomationsResponse, RepoEventFilter, RepoEventSkip, RepoEventSource, RepoEventTrigger,
    RunAutomationRequest, RunAutomationResponse, UpdateAutomationRequest,
    UpdateAutomationResponse,
};
use coc_base::store_owner::StoreId;
use coc_native_core::comments::stored::is_valid_workspace_id;
use coc_native_core::cron::{inspect_cron, resolve_time_zone, CronClock};
use coc_native_core::dreams::now_millis;
use coc_native_core::repo_groups::values::GROUP_ID_PREFIX;
use coc_native_core::schedules::fire::{create_api_token, refine_prompt, refined_instructions};
use coc_native_core::ralph::json::Js;
use coc_native_core::schedules::repo_event_store::RepoEventStore;
use coc_native_core::schedules::repo_on::repo_on_block_error;
use coc_native_core::schedules::request::{
    normalize_schedule_mode, parse_schedule_create_body_in, parse_schedule_update_body_in, Field,
};
use coc_native_core::schedules::store_service::{Destination, RepoSchedules};
use coc_native_core::schedules::{js_trim, truthy};
use coc_native_core::store::schedule_run::{load_latest_runs, load_runs, ScheduleRunRow};
use coc_native_core::transcripts::json::Json;
use prost_types::Timestamp;
use serde::{Deserialize, Serialize};
use serde_json::json;

use super::chat_automations::{instant, is_chat_key, ChatAutomations};
use super::chat_queue::ChatQueue;
use super::chat_reads::ChatReads;
use super::chat_send::Sends;
use super::ralph_runs::{self, RalphRuns};
use super::project_service::{items, text as js_text, with_database, Known};
use super::{dream_cards, failed, node_query_failed, Answer, Code, ConnectError, Registry};
use crate::services::ServiceContext;
use crate::chat_database::ChatDatabase;
use crate::own_answers::time_zone;
use crate::file_store::FileStore;
use crate::one_shot::Question;
use crate::rpc::Upstream;
use crate::schedule_runs::ScheduleRuns;
use crate::transforms::{Failure, Transforms};

pub const SERVICE: &str = "AutomationService";
/// Works only while this process owns these stores; the start checks.
pub const STORES: &[StoreId] = &[StoreId::Schedules];
pub const LIST: &str = "coc.v1.AutomationService/ListAutomations";
pub const GET: &str = "coc.v1.AutomationService/GetAutomation";
pub const CREATE: &str = "coc.v1.AutomationService/CreateAutomation";
pub const UPDATE: &str = "coc.v1.AutomationService/UpdateAutomation";
pub const DELETE: &str = "coc.v1.AutomationService/DeleteAutomation";
pub const RUN: &str = "coc.v1.AutomationService/RunAutomation";
pub const LIST_RUNS: &str = "coc.v1.AutomationService/ListAutomationRuns";
pub const CHECK_CRON: &str = "coc.v1.AutomationService/CheckCronExpression";

/// Node's `schedule-changed` event and `schedule-context` query
/// (`server/front-events.ts`).
const CHANGED_EVENT: &str = "schedule-changed";
const CONTEXT_QUERY: &str = "schedule-context";
/// How long a model may take to rewrite a prompt.
const REFINE_LIMIT: Duration = Duration::from_secs(120);
const UPDATABLE: [&str; 7] =
    ["name", "triggers", "action", "state", "on_failure_stop", "source", "api_token"];

pub fn register(registry: &mut Registry, context: &ServiceContext) {
    // The start refuses this service without the stores in `STORES`.
    let Some(store) = &context.stores.schedules else { return };
    let queue = context.stores.queue.clone().zip(context.stores.chats.clone());
    let queue = queue.map(|(queues, chats)| {
        let transforms = context.stores.transforms.clone();
        let reads = ChatReads::new(chats, context.node.clone(), transforms);
        Arc::new(ChatQueue { reads, queues, sends: Sends::default(), delivery: None })
    });
    let service = Service {
        ralph: RalphRuns::new(context.node.clone(), store.clone(), queue),
        node: context.node.clone(),
        store: store.clone(),
        chats: context.stores.chats.clone(),
        runs: context.stores.schedule_runs.clone(),
        chat_automations: ChatAutomations::new(&context.stores),
        transforms: context.stores.transforms.clone(),
    };
    macro_rules! method {
        ($path:expr, $handler:ident) => {
            let service = service.clone();
            registry.register_unary($path, move |request| {
                let service = service.clone();
                async move { service.$handler(request).await }
            });
        };
    }
    method!(LIST, list);
    method!(GET, get);
    method!(CREATE, create);
    method!(UPDATE, update);
    method!(DELETE, delete);
    method!(RUN, run);
    registry.register_unary(CHECK_CRON, |request| async move { Ok(check_cron(request)) });
    if let Some(chats) = &service.chats {
        dream_cards::register(registry, &context.node, chats);
        method!(LIST_RUNS, list_runs);
    }
}

/// `checkCronExpression`: the form's check of an expression, in the zone of
/// this computer. A new or changed expression is strict, so a refused one has
/// no next run.
fn check_cron(req: CheckCronExpressionRequest) -> CheckCronExpressionResponse {
    let time_zone = crate::own_answers::time_zone();
    let report = inspect_cron(&req.expression, now_millis(), &resolve_time_zone(&time_zone));
    let Some(error) = report.error else {
        let next_run_at = report.next_ms.map(timestamp);
        return CheckCronExpressionResponse { error: String::new(), text: report.description, next_run_at, time_zone };
    };
    CheckCronExpressionResponse { error, time_zone, ..Default::default() }
}

/// Milliseconds since the epoch as a timestamp.
fn timestamp(ms: i64) -> Timestamp {
    Timestamp { seconds: ms.div_euclid(1000), nanos: ms.rem_euclid(1000) as i32 * 1_000_000 }
}

fn invalid(message: impl Into<String>) -> Answer {
    ConnectError::new(Code::InvalidArgument, message).into()
}

fn not_found(id: &str) -> Answer {
    ConnectError::new(Code::NotFound, format!("automation {id} not found")).into()
}

/// connect-node's answer for an error that is not a `ConnectError`.
fn internal() -> Answer {
    ConnectError::new(Code::Internal, "internal error").into()
}

pub fn automation_id(workspace: &str, key: &str) -> String {
    let id = Json::Arr(vec![Json::Str(workspace.to_owned()), Json::Str(key.to_owned())]);
    URL_SAFE_NO_PAD.encode(id.stringify())
}

fn decode_id(id: &str) -> Option<(String, String)> {
    let parts: Vec<serde_json::Value> =
        serde_json::from_slice(&URL_SAFE_NO_PAD.decode(id).ok()?).ok()?;
    let part = |i: usize| parts.get(i)?.as_str().map(str::to_owned);
    Some((part(0)?, part(1)?))
}

/// The workspace and schedule an automation id names.
fn parse_id(id: &str) -> Result<(String, String), Answer> {
    let named = decode_id(id)
        .filter(|(workspace, schedule)| !schedule.is_empty() && is_valid_workspace_id(workspace));
    named.ok_or_else(|| not_found(id))
}

/// What is known about the schedules of some workspaces besides their files.
#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Context {
    time_zone: String,
    workspaces: Vec<WorkspaceContext>,
}

/// Which workspaces a request covers: a project and its repos, one repo, or all.
#[derive(Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", default)]
pub(crate) struct Scope {
    project_id: String,
    repo_id: String,
    project_only: bool,
    skip_last_run: bool,
}

#[derive(Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", default)]
struct WorkspaceContext {
    id: String,
    root_path: Option<String>,
    /// The schedules with a run in progress.
    running: Vec<String>,
    /// The latest run by schedule.
    last_runs: HashMap<String, Run>,
}

/// A run as `schedule-run-history.ts` keeps it.
#[derive(Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", default)]
struct Run {
    id: String,
    status: String,
    trigger: String,
    started_at: Option<String>,
    completed_at: Option<String>,
    process_id: Option<String>,
    task_id: Option<String>,
    error: Option<String>,
    summary: Option<String>,
    duration_ms: Option<f64>,
}

impl From<ScheduleRunRow> for Run {
    fn from(row: ScheduleRunRow) -> Self {
        Self {
            id: row.id,
            status: row.status,
            trigger: row.trigger,
            started_at: Some(row.started_at),
            completed_at: row.completed_at,
            process_id: row.process_id,
            task_id: row.task_id,
            error: row.error,
            summary: row.summary,
            duration_ms: row.duration_ms,
        }
    }
}

impl Run {
    fn message(&self) -> Result<AutomationRun, Answer> {
        let status = match self.status.as_str() {
            "running" => AutomationRunStatus::Running,
            "completed" => AutomationRunStatus::Succeeded,
            "failed" => AutomationRunStatus::Failed,
            "cancelled" => AutomationRunStatus::Cancelled,
            "missed" => AutomationRunStatus::Missed,
            _ => AutomationRunStatus::Unspecified,
        };
        Ok(AutomationRun {
            id: self.id.clone(),
            status: status.into(),
            trigger: self.trigger.clone(),
            started_at: time(self.started_at.as_deref()),
            finished_at: time(self.completed_at.as_deref()),
            chat_id: self.process_id.clone().unwrap_or_default(),
            error: self.error.clone().unwrap_or_default(),
            summary: self.summary.clone().unwrap_or_default(),
            // `Math.round`, which takes halves up.
            duration_ms: (self.duration_ms.unwrap_or(0.0) + 0.5).floor().max(0.0) as i64,
            task_id: self.task_id.clone().unwrap_or_default(),
        })
    }
}

fn time(text: Option<&str>) -> Option<Timestamp> {
    text.and_then(instant)
}

/// A field that is a text or not there.
fn text<'a>(entry: &'a Json, key: &str) -> Result<&'a str, Answer> {
    match entry.get(key) {
        None | Some(Json::Null) => Ok(""),
        Some(Json::Str(value)) => Ok(value),
        Some(_) => Err(Answer::Decline),
    }
}

fn texts(value: Option<&Json>) -> Result<Vec<String>, Answer> {
    let text = |value: &Json| value.as_str().map(str::to_owned).ok_or(Answer::Decline);
    match value {
        None | Some(Json::Null) => Ok(Vec::new()),
        Some(Json::Arr(items)) => items.iter().map(text).collect(),
        Some(value) => Ok(vec![text(value)?]),
    }
}

fn event_trigger(event: &Json) -> Result<AutomationTrigger, Answer> {
    let filters = event.get("filters").and_then(Json::as_array).unwrap_or(&[]);
    let filters = filters.iter().map(|filter| {
        Ok(RepoEventFilter {
            field: text(filter, "field")?.to_owned(),
            op: text(filter, "op")?.to_owned(),
            values: texts(filter.get("value"))?,
        })
    });
    let trigger = RepoEventTrigger {
        event: text(event, "event")?.to_owned(),
        actions: texts(event.get("actions"))?,
        filters: filters.collect::<Result<_, Answer>>()?,
    };
    Ok(AutomationTrigger { kind: Some(Kind::RepoEvent(trigger)) })
}

fn params(entry: &Json) -> Result<HashMap<String, String>, Answer> {
    match entry.get("params") {
        None | Some(Json::Null) => Ok(HashMap::new()),
        Some(Json::Obj(fields)) => fields
            .iter()
            .map(|(key, value)| Ok((key.clone(), value.as_str().ok_or(Answer::Decline)?.into())))
            .collect(),
        Some(_) => Err(Answer::Decline),
    }
}

/// `toAutomation`: a stored schedule as its message.
fn automation(
    workspace: &WorkspaceContext,
    time_zone: &str,
    entry: &Json,
    with_last_run: bool,
) -> Result<Automation, Answer> {
    let id = text(entry, "id")?;
    let status = text(entry, "status")?;
    let cron = text(entry, "cron")?;
    let mut triggers = Vec::new();
    let mut next_run_at = None;
    if !cron.is_empty() {
        // An expression saved before the check existed stays, with its reason.
        let report = inspect_cron(cron, now_millis(), &resolve_time_zone(time_zone));
        if status == "active" {
            next_run_at = report.next_ms.map(timestamp);
        }
        let kind = Kind::Cron(CronTrigger {
            expression: cron.to_owned(),
            text: if report.error.is_some() { String::new() } else { report.description },
            time_zone: time_zone.to_owned(),
            error: report.error.unwrap_or_default(),
            still_runs: report.still_runs,
        });
        triggers.push(AutomationTrigger { kind: Some(kind) });
    }
    for event in entry.get("events").and_then(Json::as_array).unwrap_or(&[]) {
        triggers.push(event_trigger(event)?);
    }
    if let Some(api) = entry.get("api").filter(|api| truthy(Some(api))) {
        let created_at = time(Some(text(api, "createdAt")?));
        triggers.push(AutomationTrigger { kind: Some(Kind::Api(ApiTrigger { created_at })) });
    }
    let mode = text(entry, "mode")?;
    let mode = match normalize_schedule_mode(entry.get("mode")) {
        Some(mode) => mode,
        None if matches!(entry.get("mode"), None | Some(Json::Null)) => "autopilot",
        None => mode,
    };
    let action = AutomationAction {
        kind: match text(entry, "targetType")? {
            "script" => AutomationActionKind::Script,
            _ => AutomationActionKind::Prompt,
        }
        .into(),
        prompt: text(entry, "target")?.to_owned(),
        provider: text(entry, "provider")?.to_owned(),
        model: text(entry, "model")?.to_owned(),
        mode: mode.to_owned(),
        output_folder: text(entry, "outputFolder")?.to_owned(),
        chat_policy: match text(entry, "chatPolicy")? {
            "one-per-item" => AutomationChatPolicy::OnePerItem,
            _ => AutomationChatPolicy::NewPerRun,
        }
        .into(),
        params: params(entry)?,
    };
    let project = workspace.id.starts_with(GROUP_ID_PREFIX);
    let place = |here: bool| if here { workspace.id.clone() } else { String::new() };
    let last_run = workspace.last_runs.get(id).filter(|_| with_last_run);
    Ok(Automation {
        id: automation_id(&workspace.id, id),
        name: text(entry, "name")?.to_owned(),
        project_id: place(project),
        repo_id: place(!project),
        triggers,
        action: Some(action),
        state: match status {
            "active" => AutomationState::Active,
            "paused" => AutomationState::Paused,
            _ => AutomationState::Stopped,
        }
        .into(),
        on_failure_stop: text(entry, "onFailure")? == "stop",
        source: match text(entry, "source")? {
            "repo" => AutomationSource::Repo,
            _ => AutomationSource::User,
        }
        .into(),
        created_at: time(Some(text(entry, "createdAt")?)),
        running: workspace.running.iter().any(|running| running == id),
        next_run_at,
        last_run: last_run.map(Run::message).transpose()?,
        ..Default::default()
    })
}

/// `scheduleBody`: the schedule request body for the fields an automation
/// sets (those in `paths` for an update), which the schedule parsers check.
fn schedule_body(automation: &Automation, paths: Option<&[String]>) -> Json {
    let has = |path: &str| paths.is_none_or(|paths| paths.iter().any(|p| p == path));
    let string = |text: &str| Json::Str(text.to_owned());
    let mut body: Vec<(String, Json)> = Vec::new();
    let mut set = |key: &str, value: Json| body.push((key.to_owned(), value));
    if has("name") {
        set("name", string(&automation.name));
    }
    if has("triggers") {
        let kinds = || automation.triggers.iter().filter_map(|trigger| trigger.kind.as_ref());
        let cron = kinds().find_map(|kind| match kind {
            Kind::Cron(cron) => Some(js_trim(&cron.expression)),
            _ => None,
        });
        set("cron", cron.filter(|cron| !cron.is_empty()).map_or(Json::Null, string));
        let events = kinds().filter_map(|kind| match kind {
            Kind::RepoEvent(event) => Some(event_body(event)),
            _ => None,
        });
        set("events", Json::Arr(events.collect()));
    }
    if has("state") {
        match automation.state() {
            AutomationState::Active => set("status", string("active")),
            AutomationState::Paused => set("status", string("paused")),
            AutomationState::Stopped => set("status", string("stopped")),
            AutomationState::Unspecified => {}
        }
    }
    if has("on_failure_stop") {
        set("onFailure", string(if automation.on_failure_stop { "stop" } else { "notify" }));
    }
    if let Some(action) = automation.action.as_ref().filter(|_| has("action")) {
        let script = action.kind() == AutomationActionKind::Script;
        let per_item = action.chat_policy() == AutomationChatPolicy::OnePerItem;
        // They come in no order.
        let params: BTreeMap<_, _> = action.params.iter().collect();
        let params = params.into_iter().map(|(key, value)| (key.clone(), string(value)));
        set("target", string(&action.prompt));
        set("targetType", string(if script { "script" } else { "prompt" }));
        set("params", Json::Obj(params.collect()));
        set("outputFolder", string(&action.output_folder));
        set("model", string(&action.model));
        set("mode", string(if action.mode.is_empty() { "autopilot" } else { &action.mode }));
        if !action.provider.is_empty() {
            set("provider", string(&action.provider));
        } else if paths.is_some() {
            set("provider", Json::Null);
        }
        set("chatPolicy", string(if per_item { "one-per-item" } else { "new-per-run" }));
    }
    Json::Obj(body)
}

fn event_body(event: &RepoEventTrigger) -> Json {
    let string = |text: &String| Json::Str(text.clone());
    let strings = |texts: &[String]| Json::Arr(texts.iter().map(string).collect());
    let mut body = vec![("event".to_owned(), string(&event.event))];
    if !event.actions.is_empty() {
        body.push(("actions".to_owned(), strings(&event.actions)));
    }
    if !event.filters.is_empty() {
        let filters = event.filters.iter().map(|filter| {
            let value = match filter.op.as_str() {
                "one_of" | "not_one_of" => strings(&filter.values),
                _ => Json::Str(filter.values.first().cloned().unwrap_or_default()),
            };
            Json::Obj(vec![
                ("field".to_owned(), string(&filter.field)),
                ("op".to_owned(), string(&filter.op)),
                ("value".to_owned(), value),
            ])
        });
        body.push(("filters".to_owned(), Json::Arr(filters.collect())));
    }
    Json::Obj(body)
}

/// The new schedule of a create request's parsed fields: those with a value.
fn new_entry(fields: Vec<Field>) -> Json {
    Json::Obj(fields.into_iter().filter_map(|(key, value)| Some((key, value?))).collect())
}

/// A schedule starts by time, repo event or API call; the others are a chat's.
fn check_triggers(automation: &Automation) -> Result<(), Answer> {
    for trigger in &automation.triggers {
        let kind = match trigger.kind {
            Some(Kind::Cron(_) | Kind::RepoEvent(_) | Kind::Api(_)) => continue,
            Some(Kind::Interval(_)) => "interval",
            Some(Kind::PullRequest(_)) => "pullRequest",
            Some(Kind::Once(_)) => "once",
            None => "unset",
        };
        return Err(invalid(format!("unsupported schedule trigger kind: {kind}")));
    }
    Ok(())
}

fn check_mask(paths: &[String]) -> Result<(), Answer> {
    let unknown: Vec<&str> =
        paths.iter().map(String::as_str).filter(|path| !UPDATABLE.contains(path)).collect();
    if paths.is_empty() {
        return Err(invalid("can't update nothing"));
    }
    if !unknown.is_empty() {
        return Err(invalid(format!("can't update {}", unknown.join(", "))));
    }
    Ok(())
}

/// One schedule, where it is and what Node knows about it.
struct Found {
    schedules: RepoSchedules,
    workspace: WorkspaceContext,
    time_zone: String,
    entry: Json,
}

#[derive(Clone)]
struct Service {
    node: Upstream,
    store: FileStore,
    /// `None` while Node owns the chat database.
    chats: Option<ChatDatabase>,
    /// `None` while Node starts the schedules.
    runs: Option<ScheduleRuns>,
    /// `None` while Node owns the chats' timers.
    chat_automations: Option<ChatAutomations>,
    ralph: RalphRuns,
    /// `None` while Node starts the agents' tools.
    transforms: Option<Transforms>,
}

fn not_refined(failure: Failure) -> Answer {
    let (code, message) = match failure {
        Failure::TimedOut => {
            (Code::DeadlineExceeded, "Instruction refinement timed out".to_owned())
        }
        Failure::Unavailable { .. } => (Code::Unavailable, failure.to_string()),
        Failure::Failed { error, .. } => {
            (Code::Internal, format!("Instruction refinement failed: {error}"))
        }
    };
    ConnectError::new(code, message).into()
}

/// The repo and Ralph session an automation id names.
fn ralph_session(id: &str) -> Option<(String, String)> {
    let (repo, key) = decode_id(id).filter(|(repo, _)| !repo.is_empty())?;
    let session = ralph_runs::session_of(&key)?.to_owned();
    Some((repo, session))
}

/// The context of a scope, as coc's `schedule-context.ts` builds it. `runs`:
/// `None` when nothing starts the schedules, since no Node server runs.
pub(crate) async fn own_context(
    runs: Option<ScheduleRuns>,
    chats: &ChatDatabase,
    scope: Scope,
) -> Result<Context, Answer> {
    with_database(chats, move |database, data_dir| {
        let known = Known::read(database, data_dir)?;
        let mut ids = if !scope.project_id.is_empty() {
            let members = match scope.project_only {
                true => Js::Undef,
                false => known.run("resolveMembers", &scope.project_id, vec![])?,
            };
            let members = items(&members).iter().map(|member| js_text(member, "workspaceId"));
            std::iter::once(scope.project_id.clone()).chain(members).collect()
        } else if !scope.repo_id.is_empty() {
            vec![scope.repo_id]
        } else {
            known.all().iter().map(|workspace| js_text(workspace, "id")).collect::<Vec<_>>()
        };
        let mut seen = HashSet::new();
        ids.retain(|id| seen.insert(id.clone()));
        let workspace = |id: String| {
            let last = match scope.skip_last_run {
                true => Vec::new(),
                false => load_latest_runs(database, &id)
                    .map_err(|error| failed("reading the schedules' runs", error))?,
            };
            let root = known.get(&id).map(|workspace| js_text(workspace, "rootPath"));
            Ok(WorkspaceContext {
                root_path: root.filter(|root| !root.is_empty()).or_else(|| runs.as_ref()?.root(&id)),
                running: runs.as_ref().map(|runs| runs.running(&id)).unwrap_or_default(),
                last_runs: last.into_iter().map(|r| (r.schedule_id.clone(), r.into())).collect(),
                id,
            })
        };
        let workspaces = ids.into_iter().map(workspace).collect::<Result<_, Answer>>()?;
        Ok(Context { time_zone: time_zone(), workspaces })
    })
    .await
}

impl Service {
    /// What whoever starts the schedules knows of a scope; declines when it
    /// does not say.
    async fn context(&self, scope: Scope) -> Result<Context, Answer> {
        let context = match (&self.runs, &self.chats) {
            (Some(runs), Some(chats)) => own_context(Some(runs.clone()), chats, scope).await?,
            _ => {
                let context = crate::rpc::query(&self.node, CONTEXT_QUERY, &json!(scope)).await;
                let context = context.map_err(|error| {
                    node_query_failed("asking Node for the automations' context", error)
                })?;
                serde_json::from_value(context)
                    .map_err(|error| failed("reading Node's automation context", error))?
            }
        };
        if context.workspaces.iter().any(|workspace| !is_valid_workspace_id(&workspace.id)) {
            return Err(Answer::Decline);
        }
        Ok(context)
    }

    /// The one workspace `id`, with the time zone.
    async fn workspace(&self, id: &str) -> Result<(WorkspaceContext, String), Answer> {
        let scope = Scope { repo_id: id.to_owned(), ..Default::default() };
        let mut context = self.context(scope).await?;
        let workspace = context.workspaces.pop().filter(|workspace| workspace.id == id);
        Ok((workspace.ok_or(Answer::Decline)?, context.time_zone))
    }

    /// The schedules of a workspace. Declines until Node has opened the store.
    fn schedules(&self, workspace: &WorkspaceContext) -> Result<RepoSchedules, Answer> {
        let data_dir = self.store.data_dir().ok_or(Answer::Decline)?;
        let root = workspace.root_path.as_deref().filter(|root| !root.is_empty());
        Ok(RepoSchedules::new(Path::new(data_dir), &workspace.id, root))
    }

    async fn find(&self, id: &str) -> Result<Found, Answer> {
        let (workspace, schedule) = parse_id(id)?;
        let (workspace, time_zone) = self.workspace(&workspace).await?;
        let schedules = self.schedules(&workspace)?;
        let entry = blocking({
            let schedules = schedules.clone();
            move || schedules.get(&schedule, now_millis() as f64)
        })
        .await?
        .map_err(|error| failed("reading the schedule", error))?
        .ok_or_else(|| not_found(id))?;
        Ok(Found { schedules, workspace, time_zone, entry })
    }

    /// The chat automation an id names: its workspace and key.
    fn chat_automation(
        &self,
        id: &str,
    ) -> Result<Option<(&ChatAutomations, String, String)>, Answer> {
        match decode_id(id).filter(|(workspace, key)| !workspace.is_empty() && is_chat_key(key)) {
            None => Ok(None),
            Some((workspace, key)) => {
                let chats = self.chat_automations.as_ref().ok_or(Answer::Decline)?;
                Ok(Some((chats, workspace, key)))
            }
        }
    }

    async fn changed(&self, workspace: &str, schedule: &str) {
        let body = serde_json::json!({ "workspaceId": workspace, "scheduleId": schedule });
        crate::rpc::send_event(&self.node, CHANGED_EVENT, &body).await;
    }

    async fn list(&self, req: ListAutomationsRequest) -> Result<ListAutomationsResponse, Answer> {
        if req.ralph {
            let ListAutomationsRequest { repo_id, repo_ids, awaiting_input_only, .. } = req;
            let automations = self.ralph.list(repo_id, repo_ids, awaiting_input_only).await?;
            return Ok(ListAutomationsResponse { automations });
        }
        let chats = match &self.chat_automations {
            _ if !req.include_chats && req.chat_id.is_empty() => None,
            Some(chats) => Some(chats),
            None => return Err(Answer::Decline),
        };
        let scoped = !req.project_id.is_empty() || !req.repo_id.is_empty();
        if let (Some(chats), false, false) = (chats, req.chat_id.is_empty(), scoped) {
            return Ok(ListAutomationsResponse { automations: chats.list(None, req.chat_id).await? });
        }
        let context = self
            .context(Scope {
 project_id: req.project_id.clone(), repo_id: req.repo_id.clone(), project_only: req.project_only, skip_last_run: req.skip_last_run })
            .await?;
        let of_chats = match chats {
            Some(chats) => {
                let ids = context.workspaces.iter().map(|workspace| workspace.id.clone());
                chats.list(scoped.then(|| ids.collect()), req.chat_id.clone()).await?
            }
            None => Vec::new(),
        };
        if !req.chat_id.is_empty() {
            return Ok(ListAutomationsResponse { automations: of_chats });
        }
        let schedules = context
            .workspaces
            .iter()
            .map(|workspace| self.schedules(workspace))
            .collect::<Result<Vec<_>, _>>()?;
        let entries = blocking(move || {
            let now = now_millis() as f64;
            let entries = schedules.iter().map(|schedules| {
                let mut entries = schedules.user_entries()?;
                entries.extend(schedules.repo_entries(now)?);
                Ok(entries)
            });
            entries.collect::<Result<Vec<_>, String>>()
        })
        .await?
        .map_err(|error| failed("reading the schedules", error))?;
        let mut automations = Vec::new();
        for (workspace, entries) in context.workspaces.iter().zip(&entries) {
            for entry in entries {
                automations.push(automation(
                    workspace,
                    &context.time_zone,
                    entry,
                    !req.skip_last_run,
                )?);
            }
        }
        automations.extend(of_chats);
        Ok(ListAutomationsResponse { automations })
    }

    async fn get(&self, req: GetAutomationRequest) -> Result<GetAutomationResponse, Answer> {
        if let Some((repo, session)) = ralph_session(&req.id) {
            let automation = Some(self.ralph.get(&repo, &session).await?);
            return Ok(GetAutomationResponse { automation, ..Default::default() });
        }
        if let Some((chats, workspace, key)) = self.chat_automation(&req.id)? {
            let automation = Some(chats.get(&workspace, &key, &req.id).await?);
            return Ok(GetAutomationResponse { automation, ..Default::default() });
        }
        let runs = match &self.runs {
            _ if !req.include_events => None,
            Some(runs) => Some(runs),
            None => return Err(Answer::Decline),
        };
        let found = self.find(&req.id).await?;
        let automation =
            Some(automation(&found.workspace, &found.time_zone, &found.entry, true)?);
        let Some(runs) = runs else {
            return Ok(GetAutomationResponse { automation, ..Default::default() });
        };
        let source = runs.event_source(&found.workspace.id);
        let string = |of: &Js, key: &str| match of.prop(key) {
            Js::Str(text) => text,
            _ => String::new(),
        };
        let event_source = RepoEventSource {
            state: string(&source, "state"),
            repo: string(&source, "repo"),
            reason: string(&source, "reason"),
            last_polled_at: instant(&string(&source, "lastPolledAt")),
        };
        let database = self.chats.as_ref().and_then(ChatDatabase::get).ok_or(Answer::Decline)?;
        let schedule = text(&found.entry, "id")?.to_owned();
        let read = move || {
            RepoEventStore::new(database)
                .and_then(|store| store.list_skips(&found.workspace.id, &schedule))
        };
        let skips = blocking(read)
            .await?
            .map_err(|error| failed("reading the schedule's skipped events", error))?;
        let skipped_events = skips.iter().map(|skip| {
            Ok(RepoEventSkip {
                at: instant(text(skip, "at")?),
                event: text(skip, "event")?.to_owned(),
                action: text(skip, "action")?.to_owned(),
                summary: text(skip, "summary")?.to_owned(),
                url: text(skip, "url")?.to_owned(),
                reason: text(skip, "reason")?.to_owned(),
            })
        });
        let skipped_events = skipped_events.collect::<Result<_, Answer>>()?;
        Ok(GetAutomationResponse { automation, event_source: Some(event_source), skipped_events })
    }

    /// Run a schedule now, which answers when the run has ended, or act on a
    /// Ralph session.
    async fn run(&self, req: RunAutomationRequest) -> Result<RunAutomationResponse, Answer> {
        if let Some((repo, session)) = ralph_session(&req.id) {
            let (automation, done) = self.ralph.act(&repo, &session, req.ralph_action).await?;
            return Ok(RunAutomationResponse {
                automation: Some(automation),
                ralph: Some(done),
                ..Default::default()
            });
        }
        if req.ralph_action.is_some() {
            return Err(invalid("ralph actions need a Ralph session id"));
        }
        let runs = self.runs.as_ref().ok_or(Answer::Decline)?;
        if decode_id(&req.id).is_some_and(|(_, key)| key == dream_cards::AUTOMATION_KEY) {
            return Err(Answer::Decline);
        }
        if self.chat_automation(&req.id)?.is_some() {
            let why = "a chat automation can't run by hand";
            return Err(ConnectError::new(Code::FailedPrecondition, why).into());
        }
        let found = self.find(&req.id).await?;
        let database = self.chats.as_ref().and_then(ChatDatabase::get).ok_or(Answer::Decline)?;
        // What this front cannot answer goes to Node before the run starts.
        automation(&found.workspace, &found.time_zone, &found.entry, true)?;
        let schedule = text(&found.entry, "id")?.to_owned();
        let (workspace, root) = (found.workspace.id.clone(), found.workspace.root_path.clone());
        let ran = runs.run_by_hand(&workspace, root, &schedule, &req.text).await;
        let ran = ran
            .map_err(|error| failed("starting the run", error))?
            .ok_or_else(|| ConnectError::new(Code::NotFound, "Schedule not found"))?;
        eprintln!("[Schedule] manual-run scheduleId={schedule} repoId={workspace}");
        let rows = blocking(move || load_runs(&database, &workspace, &schedule))
            .await?
            .map_err(|error| failed("reading the schedule's runs", error))?;
        let run = rows.into_iter().find(|row| row.id == ran).map(Run::from);
        // The run may have stopped the schedule.
        let now = self.find(&req.id).await.unwrap_or(found);
        let automation = automation(&now.workspace, &now.time_zone, &now.entry, true);
        Ok(RunAutomationResponse {
            automation: Some(automation.map_err(written)?),
            run: run.map(|run| run.message()).transpose().map_err(written)?,
            ..Default::default()
        })
    }

    /// Each run is written to the database as it starts and ends.
    async fn list_runs(
        &self,
        req: ListAutomationRunsRequest,
    ) -> Result<ListAutomationRunsResponse, Answer> {
        let of_chat = decode_id(&req.id).is_some_and(|(_, key)| is_chat_key(&key));
        if of_chat || ralph_session(&req.id).is_some() {
            return Ok(ListAutomationRunsResponse::default());
        }
        let database = self.chats.as_ref().and_then(ChatDatabase::get).ok_or(Answer::Decline)?;
        let found = self.find(&req.id).await?;
        let schedule = text(&found.entry, "id")?.to_owned();
        let rows = blocking(move || load_runs(&database, &found.workspace.id, &schedule))
            .await?
            .map_err(|error| failed("reading the schedule's runs", error))?;
        let runs = rows.into_iter().map(|row| Run::from(row).message()).collect::<Result<_, _>>()?;
        Ok(ListAutomationRunsResponse { runs })
    }

    async fn create(
        &self,
        req: CreateAutomationRequest,
    ) -> Result<CreateAutomationResponse, Answer> {
        if let Some(start) = req.ralph {
            let ralph = Some(self.ralph.start(start).await?);
            return Ok(CreateAutomationResponse { ralph, ..Default::default() });
        }
        if req.project_id.is_empty() == req.repo_id.is_empty() {
            return Err(invalid("set exactly one of project_id and repo_id"));
        }
        if req.automation.is_none() {
            return Err(invalid("automation is required"));
        }
        if !req.chat_id.is_empty() {
            if req.validate_only {
                return Err(invalid("validate_only is not for chat automations"));
            }
            let chats = self.chat_automations.as_ref().ok_or(Answer::Decline)?;
            let automation = Some(chats.create(req).await?);
            return Ok(CreateAutomationResponse { automation, ..Default::default() });
        }
        let wanted = req.automation.unwrap_or_default();
        if req.run_once {
            return Err(invalid("run_once needs chat_id"));
        }
        check_triggers(&wanted)?;
        if req.refine_prompt {
            if !req.validate_only {
                return Err(invalid("refine_prompt needs validate_only"));
            }
            let workspace = if req.project_id.is_empty() { req.repo_id } else { req.project_id };
            return self.refine(&workspace, wanted, &req.refine_hint).await;
        }
        let workspace = if req.project_id.is_empty() { req.repo_id } else { req.project_id };
        if !is_valid_workspace_id(&workspace) {
            return Err(invalid("Invalid workspace ID"));
        }
        let (workspace, time_zone) = self.workspace(&workspace).await?;
        let clock = CronClock::in_zone(Some(&time_zone));
        let entry = new_entry(
            parse_schedule_create_body_in(&schedule_body(&wanted, None), &clock)
                .map_err(invalid)?,
        );
        if req.validate_only {
            let automation = Some(wanted);
            return Ok(CreateAutomationResponse { automation, ..Default::default() });
        }
        let schedules = self.schedules(&workspace)?.in_time_zone(Some(&time_zone));
        let entry = blocking(move || schedules.create(&entry, now_millis() as f64))
            .await?
            .map_err(invalid)?;
        self.changed(&workspace.id, text(&entry, "id")?).await;
        let automation = automation(&workspace, &time_zone, &entry, false).map_err(written)?;
        Ok(CreateAutomationResponse { automation: Some(automation), ..Default::default() })
    }

    /// The draft with a model's rewrite of its prompt; Node asks the model
    /// while it starts the agents' tools.
    async fn refine(
        &self,
        workspace: &str,
        mut wanted: Automation,
        hint: &str,
    ) -> Result<CreateAutomationResponse, Answer> {
        let transforms = self.transforms.as_ref().ok_or(Answer::Decline)?;
        let action = wanted.action.get_or_insert_default();
        let prompt = refine_prompt(&action.prompt, hint)
            .ok_or_else(|| invalid("Missing required field: instructions"))?;
        let scope = Scope { repo_id: workspace.to_owned(), ..Default::default() };
        let known = self.context(scope).await?.workspaces.pop();
        let question = Question {
            prompt,
            model: Some(js_trim(&action.model).to_owned()).filter(|model| !model.is_empty()),
            folder: known.and_then(|known| known.root_path).filter(|root| !root.is_empty()),
            ..Default::default()
        };
        let answer = transforms.ask_cli(&self.node, question, REFINE_LIMIT).await;
        let raw_prompt = answer.map_err(not_refined)?.text;
        action.prompt = refined_instructions(&raw_prompt);
        if action.prompt.is_empty() {
            let message = "Instruction refinement returned an empty result";
            return Err(ConnectError::new(Code::Internal, message).into());
        }
        Ok(CreateAutomationResponse {
            automation: Some(wanted),
            raw_prompt,
            ..Default::default()
        })
    }

    async fn update(
        &self,
        req: UpdateAutomationRequest,
    ) -> Result<UpdateAutomationResponse, Answer> {
        let wanted = req.automation.filter(|automation| !automation.id.is_empty());
        let wanted = wanted.ok_or_else(|| invalid("automation.id is required"))?;
        if ralph_session(&wanted.id).is_some() {
            return Err(invalid("a Ralph session changes through RunAutomation ralph actions"));
        }
        let paths = req.update_mask.unwrap_or_default().paths;
        if let Some((chats, workspace, key)) = self.chat_automation(&wanted.id)? {
            check_mask(&paths)?;
            if paths.iter().any(|path| path != "state") {
                return Err(invalid("a chat automation takes only state"));
            }
            let state = wanted.state();
            let automation = Some(chats.set_state(&workspace, &key, &wanted.id, state).await?);
            return Ok(UpdateAutomationResponse { automation, ..Default::default() });
        }
        parse_id(&wanted.id)?;
        check_mask(&paths)?;
        let Found { schedules, workspace, time_zone, mut entry } = self.find(&wanted.id).await?;
        // What this front cannot answer goes to Node before anything changes.
        automation(&workspace, &time_zone, &entry, true)?;

        let mut id = text(&entry, "id")?.to_owned();
        let has = |path: &str| paths.iter().any(|p| p == path);
        let plain: Vec<String> = paths
            .iter()
            .filter(|p| !matches!(p.as_str(), "source" | "api_token"))
            .cloned()
            .collect();
        if has("triggers") {
            check_triggers(&wanted)?;
        }
        if !plain.is_empty() {
            let clock = CronClock::in_zone(Some(&time_zone));
            let updates =
                parse_schedule_update_body_in(&schedule_body(&wanted, Some(&plain)), &clock)
                    .map_err(invalid)?;
            let schedules = schedules.clone().in_time_zone(Some(&time_zone));
            let events = updates.iter().find(|(key, _)| key == "events");
            if let Some((_, events)) = events.filter(|_| is_repo(&entry)) {
                check_on_block(events.as_ref())?;
            }
            let (schedules, target) = (schedules.clone(), id.clone());
            let now = now_millis() as f64;
            entry = blocking(move || schedules.update(&target, &updates, now))
                .await?
                .map_err(|error| {
                    if error.starts_with("Invalid cron expression") { invalid(error) } else { internal() }
                })?
                .ok_or_else(|| not_found(&wanted.id))?;
            self.changed(&workspace.id, &id).await;
        }
        let mut api_token = String::new();
        if has("api_token") {
            let on = wanted.triggers.iter().any(|t| matches!(t.kind, Some(Kind::Api(_))));
            let mut api = None;
            if on {
                let made = create_api_token(now_millis() as f64).map_err(|_| internal())?;
                let made_api = made.prop("api").stringify().and_then(|api| Json::parse(&api));
                api = Some(made_api.ok_or_else(internal)?);
                api_token = made.prop("token").js_string();
            }
            let (schedules, target) = (schedules.clone(), id.clone());
            let now = now_millis() as f64;
            entry = blocking(move || schedules.set_api(&target, api.as_ref(), now))
                .await?
                .map_err(|_| internal())?
                .ok_or_else(internal)?;
            self.changed(&workspace.id, &id).await;
        }
        if has("source") {
            let destination = match wanted.source() {
                AutomationSource::User => Destination::User,
                AutomationSource::Repo => Destination::Repo,
                AutomationSource::Unspecified => {
                    return Err(invalid("source must be USER or REPO"))
                }
            };
            if destination == Destination::Repo {
                check_on_block(entry.get("events"))?;
            }
            let (schedules, target) = (schedules.clone(), id.clone());
            let now = now_millis() as f64;
            entry = blocking(move || schedules.move_to(&target, destination, now))
                .await?
                .map_err(invalid)?;
            let moved = text(&entry, "id").map_err(written)?.to_owned();
            self.changed(&workspace.id, &id).await;
            self.changed(&workspace.id, &moved).await;
            id = moved;
        }
        debug_assert_eq!(text(&entry, "id").ok(), Some(id.as_str()));
        let automation = automation(&workspace, &time_zone, &entry, true).map_err(written)?;
        Ok(UpdateAutomationResponse { automation: Some(automation), api_token })
    }

    async fn delete(
        &self,
        req: DeleteAutomationRequest,
    ) -> Result<DeleteAutomationResponse, Answer> {
        if ralph_session(&req.id).is_some() {
            let why = "a Ralph session can't be deleted; stop it with RunAutomation ralph_stop";
            return Err(invalid(why));
        }
        if let Some((chats, workspace, key)) = self.chat_automation(&req.id)? {
            chats.remove(&workspace, &key, &req.id).await?;
            return Ok(DeleteAutomationResponse {});
        }
        let Found { schedules, workspace, entry, .. } = self.find(&req.id).await?;
        let id = text(&entry, "id")?.to_owned();
        let target = id.clone();
        match blocking(move || schedules.remove(&target)).await? {
            Ok(true) => {}
            Ok(false) => return Err(not_found(&req.id)),
            Err(message) => {
                let gone = message.contains("not found") || message.contains("not available");
                let code = if gone { Code::NotFound } else { Code::Internal };
                return Err(ConnectError::new(code, message).into());
            }
        }
        self.changed(&workspace.id, &id).await;
        Ok(DeleteAutomationResponse {})
    }
}

/// A request whose change is made is never left to Node, which would make it
/// again.
fn written(answer: Answer) -> Answer {
    match answer {
        Answer::Decline => internal(),
        answer => answer,
    }
}

fn is_repo(entry: &Json) -> bool {
    entry.get("source").and_then(Json::as_str) == Some("repo")
}

fn check_on_block(events: Option<&Json>) -> Result<(), Answer> {
    let events = events.and_then(Json::as_array).unwrap_or(&[]);
    repo_on_block_error(events).map_or(Ok(()), |error| Err(invalid(error)))
}

/// Run file work off the async threads.
async fn blocking<T: Send + 'static>(
    work: impl FnOnce() -> T + Send + 'static,
) -> Result<T, Answer> {
    tokio::task::spawn_blocking(work).await.map_err(|_| internal())
}
