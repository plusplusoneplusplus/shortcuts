//! Dreams, when this front owns them (`COC_STORE_OWNER_DREAMS=server`, which
//! needs the chat database and the queue): when one is due, and running it. For
//! `node` they are coc's `server/dreams/` and its dream executors.
//!
//! - **When**: [`Dreams::watch`] looks at each repo with dreams on, at the start
//!   and then every `dreams.idleCheckIntervalMs`. The chats and the queue are
//!   here; Node says what the settings are (`dreams-idle`) and queues a run for
//!   a repo that is idle (`dreams-enqueue`), as it does for one a person asked for.
//!   Without Node, [`crate::own_dreams`] answers these, and `turn_start` runs the
//!   task's side.
//! - **Running**: the task goes to Node's `run-task` stream, as a chat's turn
//!   does ([`crate::chat_runner`]). Node makes and ends the task's own chat, and
//!   sends the dream back when its provider runs here. A dream that came here is
//!   never given back. [`run::run`] decides what happens in it, and Node hears of
//!   each change of its record (`dream-run-changed`) for its task group.
//!
//! The analyzer and the critic are each a chat of their own, whose model gets
//! the bundled `dream` skill in place of its system prompt and may do nothing
//! but answer ([`Provider::answer`]).
//!
//! [`Provider::answer`]: crate::chat_turns::Provider::answer

use std::collections::HashMap;
use std::path::Path;
use std::sync::Arc;
use std::time::Duration;

use async_trait::async_trait;
use coc_native_core::dreams::candidate::DREAM_CARD_CATEGORIES;
use coc_native_core::dreams::run::{self, DreamAsk, DreamHost, HostError};
use coc_native_core::dreams::store::{DreamClock, DreamStore, SystemClock};
use coc_native_core::dreams::{idle, iso_from_millis, now_millis};
use coc_native_core::executors::process_lifecycle::{settled_status, Outcome as Settled};
use coc_native_core::forge_skills::extract_skill_section;
use coc_native_core::forge_skills::resolver::resolve_skill;
use coc_native_core::ralph::json::Js;
use coc_native_core::shared_chat::build_prompt_preview;
use coc_native_core::sqlite::process_reads::ProcessFilter;
use coc_native_core::sqlite::{Database, Error as SqliteError};
use coc_native_core::store::process_index::{summaries_json, ReplyPreviews};
use coc_native_core::store::process_ops::{
    append_turn, get_conversation_turns_json, get_process_head_json, insert_process_json,
    update_process_json,
};
use coc_native_core::store::tool_output::process_result_text;
use coc_native_core::transcripts::json::Json;
use serde::Deserialize;
use serde_json::{json, Value};
use tokio::runtime::Handle;
use tokio_util::sync::CancellationToken;

use crate::chat_database::ChatDatabase;
use crate::chat_runner::Providers;
use crate::one_shot::{Question, Reply};
use crate::rpc::{self, Upstream};
use crate::task_queues::TaskQueues;
use crate::turn_end::{now_iso, ordered, spread, text_of, to_value, token_updates};
use crate::turns::{run_task, Outcome, Runner, Turn};

const SKILL: &str = "dream";
/// Where the analyzer's section of the skill names the kinds of cards.
const CATEGORIES: &str = "{{dreamCardCategories}}";

#[derive(Clone)]
pub struct Dreams {
    chats: ChatDatabase,
    queues: TaskQueues,
}

/// Node's answer to `dreams-idle`.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Settings {
    interval_ms: Option<f64>,
    min_idle_ms: Option<f64>,
    /// The ones that may dream; none while dreams are off.
    repos: Vec<String>,
}

impl Dreams {
    pub fn new(chats: ChatDatabase, queues: TaskQueues) -> Self {
        Self { chats, queues }
    }

    /// What runs the dreams of `providers` for the queue.
    pub fn runner(&self, node: Upstream, providers: Providers) -> Arc<dyn Runner> {
        Arc::new(DreamRunner { chats: self.chats.clone(), node, providers })
    }

    /// Queue a dream for each repo that has been idle long enough, from now on.
    pub async fn watch(self, node: Upstream) {
        loop {
            let interval = match rpc::query_as::<Settings>(&node, "dreams-idle", &json!({})).await {
                Ok(settings) => {
                    for repo in &settings.repos {
                        if let Err(error) = self.look(&node, repo, settings.min_idle_ms).await {
                            crate::startup_retry::say(format_args!(
                                "[coc-server] no idle dream for {repo}: {error}"
                            ));
                        }
                    }
                    settings.interval_ms
                }
                Err(error) => {
                    crate::startup_retry::say(format_args!(
                        "[coc-server] cannot ask Node which repos may dream: {error}"
                    ));
                    None
                }
            };
            let interval = idle::idle_check_interval_ms(interval.map(Json::Num).as_ref());
            tokio::time::sleep(Duration::from_millis(interval as u64)).await;
        }
    }

    async fn look(&self, node: &Upstream, repo: &str, min_idle: Option<f64>) -> Result<(), String> {
        if self.is_idle(repo, min_idle).await? {
            let queued = rpc::slow_query(node, "dreams-enqueue", &json!({ "repo": repo })).await;
            queued.map_err(|error| error.to_string())?;
        }
        Ok(())
    }

    /// Whether nothing runs or waits in the repo, and its last chat was long
    /// enough ago. One without chats has nothing to dream about.
    async fn is_idle(&self, repo: &str, min_idle: Option<f64>) -> Result<bool, String> {
        let tasks = self.queues.read(None, |queue| {
            let of = |task: &Js, status| {
                Js::obj(vec![
                    ("status", Js::str(status)),
                    ("repoId", task.prop("repoId")),
                    ("payloadWorkspaceId", task.prop("payload").prop("workspaceId")),
                ])
            };
            let queued = queue.tasks.items().map(|task| of(task, "queued"));
            queued.chain(queue.tasks.running().map(|task| of(task, "running"))).collect::<Vec<_>>()
        });
        let of = repo.to_owned();
        let read = move |database: &Database| {
            let running = ProcessFilter {
                process_type: Some("chat".into()),
                statuses: Some(vec!["running".into()]),
                ..of_repo(&of, 100)
            };
            let running = entries(database, &running)?;
            let running = list(&running).iter().map(|chat| {
                let id = chat.prop("id").js_string();
                let turns = parsed(&get_conversation_turns_json(database, &id)?);
                Ok(Js::obj(vec![("processId", Js::Str(id)), ("turns", turns)]))
            });
            let running = running.collect::<Result<Vec<_>, SqliteError>>()?;
            Ok((running, entries(database, &of_repo(&of, 1))?))
        };
        let (running, latest) = self.chats.transaction(read).await?;
        let Some(latest) = list(&latest).first() else { return Ok(false) };
        let at = ["activityAt", "lastEventAt", "endTime", "startTime"];
        let at = at.into_iter().map(|key| latest.prop(key)).find(|at| !at.is_nullish());
        let input = Js::obj(vec![
            ("workspaceId", Js::str(repo)),
            ("minIdleMs", Js::opt_num(min_idle)),
            ("nowMs", Js::Num(now_millis() as f64)),
            ("tasks", Js::Arr(tasks.into_iter().flatten().collect())),
            ("runningChats", Js::Arr(running)),
            ("latestActivityAt", at.unwrap_or(Js::Undef)),
        ]);
        let ready = idle::check_idle_readiness(&to_json(&input));
        Ok(matches!(ready.get("isIdle"), Some(Json::Bool(true))))
    }
}

fn of_repo(repo: &str, limit: i64) -> ProcessFilter {
    ProcessFilter { workspace_id: Some(repo.to_owned()), limit: Some(limit), ..Default::default() }
}

fn entries(database: &Database, filter: &ProcessFilter) -> Result<Js, SqliteError> {
    let page = summaries_json(database, &ReplyPreviews::default(), filter, &HashMap::new())?;
    Ok(parsed(&page).prop("entries"))
}

fn list(value: &Js) -> &[Js] {
    match value {
        Js::Arr(items) => items,
        _ => &[],
    }
}

fn parsed(json: &str) -> Js {
    Js::parse(json).unwrap_or(Js::Null)
}

/// As `JSON.stringify` writes it.
fn text(value: &Js) -> String {
    value.stringify().unwrap_or_default()
}

fn to_json(value: &Js) -> Json {
    Json::parse(&text(value)).unwrap_or(Json::Null)
}

struct DreamRunner {
    chats: ChatDatabase,
    node: Upstream,
    providers: Providers,
}

/// A dream Node sends back to run here.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Begun {
    /// [`run::run`]'s, as JSON text.
    job: String,
    /// The proxy Codex sends its requests to; empty for none.
    codex_base_url: String,
}

#[async_trait]
impl Runner for DreamRunner {
    fn takes(&self, turn: &Turn) -> bool {
        turn.kind == "dream-run" && !self.providers.is_empty()
    }

    async fn run(&self, turn: Turn, cancel: CancellationToken) -> Outcome {
        run_task(&self.node, &turn, &self.providers, |begun| self.dream(begun, &cancel)).await
    }
}

impl DreamRunner {
    /// The answer is Node's `ServerTurnEnd`, with the run's result as the response.
    async fn dream(&self, begun: Begun, cancel: &CancellationToken) -> Value {
        match self.result(begun, cancel).await {
            Ok(result) => json!({ "outcome": "done", "response": result }),
            Err(message) => json!({ "outcome": "failed", "message": message }),
        }
    }

    async fn result(&self, begun: Begun, cancel: &CancellationToken) -> Result<String, String> {
        let job = Json::parse(&begun.job).ok_or("The dream's settings could not be read.")?;
        let database = self.chats.get().ok_or("the chat database is not open")?;
        let mut host = Host {
            runtime: Handle::current(),
            chats: self.chats.clone(),
            node: self.node.clone(),
            providers: self.providers.clone(),
            codex_base_url: begun.codex_base_url,
            cancel: cancel.clone(),
        };
        let run = tokio::task::spawn_blocking(move || {
            let store = DreamStore::new(database).map_err(|error| error.to_string())?;
            run::run(&mut host, &store, &job).map_err(|error| error.to_string())
        });
        run.await.map_err(|error| error.to_string())?.map(|result| result.stringify())
    }
}

/// What a dream asks for, from the thread it runs on.
struct Host {
    runtime: Handle,
    chats: ChatDatabase,
    node: Upstream,
    providers: Providers,
    codex_base_url: String,
    cancel: CancellationToken,
}

fn unasked(message: impl ToString) -> HostError {
    HostError { id: None, message: message.to_string(), process_id: None }
}

impl DreamHost for Host {
    fn ask(&mut self, ask: DreamAsk) -> Result<Json, HostError> {
        match ask {
            DreamAsk::Changed(run) => {
                let run: Value = serde_json::from_str(&run.stringify()).map_err(unasked)?;
                let told = json!({ "run": run });
                let told = rpc::slow_query(&self.node, "dream-run-changed", &told);
                self.runtime.block_on(told).map(|_| Json::Null).map_err(unasked)
            }
            DreamAsk::Chats(query) => {
                let given = |key: &str| query.get(key).and_then(Json::as_str).unwrap_or_default();
                let limit = match query.get("limit") {
                    Some(Json::Num(limit)) => *limit as i64,
                    _ => 0,
                };
                let filter = ProcessFilter {
                    statuses: Some(vec![given("status").to_owned()]),
                    ..of_repo(given("workspaceId"), limit)
                };
                let read = entries(&self.database()?, &filter).map_err(unasked)?;
                Ok(to_json(&read))
            }
            DreamAsk::Turns(id) => {
                let read = get_conversation_turns_json(&self.database()?, id).map_err(unasked)?;
                Ok(Json::parse(&read).unwrap_or(Json::Null))
            }
            DreamAsk::Step(request) => {
                let request: StepRequest =
                    serde_json::from_str(&request.stringify()).map_err(unasked)?;
                self.runtime.block_on(self.step(request))
            }
        }
    }

    fn store<T>(&mut self, operation: impl FnOnce(&mut dyn DreamClock) -> T) -> T {
        operation(&mut SystemClock)
    }
}

/// The analyzer's or the critic's part of a dream.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct StepRequest {
    /// `analyzer` or `critic`.
    purpose: String,
    workspace_id: String,
    run_id: String,
    prompt: String,
    timeout_ms: f64,
    provider: String,
    model: Option<String>,
    reasoning_effort: Option<String>,
    parent_process_id: Option<String>,
    analyzer_process_id: Option<String>,
}

impl Host {
    fn database(&self) -> Result<Database, HostError> {
        self.chats.get().ok_or_else(|| unasked("the chat database is not open"))
    }

    /// Ask the model in a chat of its own: `{ processId, response }`.
    async fn step(&self, request: StepRequest) -> Result<Json, HostError> {
        let folder =
            self.chats.data_dir().ok_or_else(|| unasked("the data folder is not known"))?;
        let instructions = instructions(&folder, &request.purpose).map_err(unasked)?;
        let provider = self.providers.iter().find(|(name, _)| *name == request.provider);
        let (_, provider) = provider.ok_or_else(|| {
            unasked(format!("coc-server does not run {} dreams.", request.provider))
        })?;
        let id = self.begin(&request).await.map_err(unasked)?;
        let failed =
            |message: String| HostError { id: None, message, process_id: Some(id.clone()) };
        let question = Question {
            prompt: request.prompt.clone(),
            instructions: Some(instructions),
            model: request.model.clone(),
            effort: request.reasoning_effort.clone(),
            mode: Some("interactive"),
            limit: Duration::from_millis(request.timeout_ms.max(0.0) as u64),
            ..Question::default()
        };
        let answer = tokio::select! {
            biased;
            () = self.cancel.cancelled() => Err(format!("Dream {} was cancelled", request.purpose)),
            answer = provider.answer(question, &self.codex_base_url) => answer,
        };
        let text = answer.as_ref().map(|reply| reply.text.clone()).map_err(Clone::clone);
        let model = request.model.clone();
        self.end(&id, answer, model).await.map_err(&failed)?;
        let text = text.map_err(&failed)?;
        Ok(Json::Obj(vec![
            ("processId".into(), Json::Str(id.clone())),
            ("response".into(), Json::Str(text)),
        ]))
    }

    /// Store the step's chat with its question.
    async fn begin(&self, request: &StepRequest) -> Result<String, String> {
        let (chat, id) = chat_of(request);
        let turns = Js::Arr(vec![Js::obj(vec![
            ("role", Js::str("user")),
            ("content", Js::str(&request.prompt)),
            ("timestamp", chat.prop("startTime")),
            ("turnIndex", Js::Num(0.0)),
            ("timeline", Js::Arr(Vec::new())),
            ("model", Js::opt_str(request.model.as_deref())),
            ("mode", Js::str("ask")),
        ])]);
        let write =
            move |database: &Database| insert_process_json(database, &text(&chat), &text(&turns));
        self.chats.transaction(write).await?;
        self.changed(&id, "added").await;
        Ok(id)
    }

    /// Store the step's answer, or why there is none, unless its chat has ended already.
    async fn end(
        &self,
        id: &str,
        answer: Result<Reply, String>,
        asked: Option<String>,
    ) -> Result<(), String> {
        let (of, stopped) = (id.to_owned(), self.cancel.is_cancelled());
        let write = move |database: &Database| {
            let Some(head) = get_process_head_json(database, &of, false)? else { return Ok(()) };
            let head = parsed(&head);
            let outcome = if answer.is_ok() { Settled::Success } else { Settled::Failure };
            let current = text_of(&head.prop("status"));
            let status = settled_status(outcome, current.as_deref(), stopped);
            let mut fields = Vec::new();
            if let Some(status) = status {
                fields = vec![("status", Js::str(status)), ("endTime", now_iso())];
            }
            match answer {
                Ok(reply) => {
                    let model = Js::opt_str(reply.model.or(asked).as_deref());
                    append_turn(database, &of, turn_of(&reply.text, &model, &reply.usage), &now())?;
                    if status.is_some() {
                        let result = Js::obj(vec![
                            ("response", Js::str(&reply.text)),
                            ("effectiveModel", model.clone()),
                            ("sessionId", Js::str(&reply.session_id)),
                            ("tokenUsage", reply.usage.clone()),
                            ("timeline", Js::Arr(Vec::new())),
                        ]);
                        let result = process_result_text(&text(&result));
                        fields.push(("result", Js::Str(result)));
                        fields.push(("sdkSessionId", Js::str(&reply.session_id)));
                        if model != Js::Undef {
                            let metadata = spread(&head.prop("metadata"), vec![("model", model)]);
                            fields.push(("metadata", metadata));
                        }
                        let usage = Some(to_value(&reply.usage)).filter(|usage| !usage.is_null());
                        fields.extend(token_updates(&head, usage.as_ref()));
                    }
                }
                Err(message) if status == Some("failed") => {
                    fields.push(("error", Js::Str(message)));
                }
                Err(_) => {}
            }
            if !fields.is_empty() {
                let (json, keys) = ordered(fields);
                update_process_json(database, &of, &json, &keys)?;
            }
            Ok(())
        };
        self.chats.transaction(write).await?;
        self.changed(id, "updated").await;
        Ok(())
    }

    /// Node's pages read the chat again.
    async fn changed(&self, id: &str, change: &str) {
        let body = json!({ "chatId": id, "change": change });
        rpc::send_event(&self.node, "chat-changed", &body).await;
    }
}

fn now() -> String {
    iso_from_millis(now_millis())
}

/// A step's chat as it starts, without its question, and its id.
fn chat_of(request: &StepRequest) -> (Js, String) {
    let StepRequest { purpose, workspace_id, run_id, .. } = request;
    let (kind, name) = (format!("dream-{purpose}"), format!("Dream {purpose}"));
    let random = uuid::Uuid::new_v4().simple().to_string();
    let task = format!("{kind}-{run_id}-{}", &random[..8]);
    let id = format!("queue_{task}");
    let given = |text: &Option<String>| Js::opt_str(text.as_deref());
    let preview = build_prompt_preview(&request.prompt.encode_utf16().collect::<Vec<_>>());
    let step = Js::obj(vec![
        ("kind", Js::str(purpose)),
        ("purpose", Js::str(&name)),
        ("workspaceId", Js::str(workspace_id)),
        ("runId", Js::str(run_id)),
        ("readOnly", Js::Bool(true)),
        ("toolsEnabled", Js::Bool(false)),
        ("mcpEnabled", Js::Bool(false)),
        ("permissionPolicy", Js::str("deny-all")),
        ("timeoutMs", Js::Num(request.timeout_ms)),
        ("skill", Js::obj(vec![("name", Js::str(SKILL)), ("section", Js::str(purpose))])),
        ("parentProcessId", given(&request.parent_process_id)),
        ("analyzerProcessId", given(&request.analyzer_process_id)),
    ]);
    let metadata = Js::obj(vec![
        ("type", Js::str(&kind)),
        ("queueTaskId", Js::Str(task)),
        ("priority", Js::str("low")),
        ("model", given(&request.model)),
        ("reasoningEffort", given(&request.reasoning_effort)),
        ("mode", Js::str("ask")),
        ("workspaceId", Js::str(workspace_id)),
        ("provider", Js::str(&request.provider)),
        ("dreamStep", step),
    ]);
    let chat = Js::obj(vec![
        ("id", Js::str(&id)),
        ("type", Js::Str(kind)),
        ("promptPreview", Js::Str(String::from_utf16_lossy(&preview))),
        ("fullPrompt", Js::str(&request.prompt)),
        ("status", Js::str("running")),
        ("startTime", now_iso()),
        ("parentProcessId", given(&request.parent_process_id)),
        ("title", Js::Str(name)),
        ("metadata", metadata),
    ]);
    (chat, id)
}

/// A step's answer in its chat.
fn turn_of(text: &str, model: &Js, usage: &Js) -> Js {
    Js::obj(vec![
        ("role", Js::str("assistant")),
        ("content", Js::str(text)),
        ("timestamp", now_iso()),
        ("timeline", Js::Arr(Vec::new())),
        ("model", model.clone()),
        ("tokenUsage", usage.clone()),
    ])
}

/// The system prompt of a step: its section of the installed `dream` skill.
fn instructions(data_dir: &Path, purpose: &str) -> Result<String, String> {
    let root = data_dir.to_string_lossy();
    let skills = data_dir.join("skills");
    let skill = resolve_skill(&root, SKILL, &root, Some(&skills.to_string_lossy()))
        .map_err(|error| error.message)?;
    let section = extract_skill_section(&skill.content, purpose)
        .ok_or_else(|| format!("The {SKILL} skill has no section \"{purpose}\"."))?;
    Ok(section.replace(CATEGORIES, &DREAM_CARD_CATEGORIES.join(", ")))
}

#[cfg(test)]
mod tests {
    use std::sync::Mutex;

    use super::*;
    use crate::task_queues::tests::Node;

    fn chat(database: &Database, id: &str, kind: &str, status: &str, ago_ms: i64, streaming: bool) {
        let at = Js::Str(iso_from_millis(now_millis() - ago_ms));
        let chat = Js::obj(vec![
            ("id", Js::str(id)),
            ("type", Js::str(kind)),
            ("promptPreview", Js::str("hi")),
            ("fullPrompt", Js::str("hi")),
            ("status", Js::str(status)),
            ("startTime", at.clone()),
            ("endTime", at.clone()),
            ("metadata", Js::obj(vec![("workspaceId", Js::str("repo"))])),
        ]);
        let turn = Js::obj(vec![
            ("role", Js::str("assistant")),
            ("content", Js::str("hi")),
            ("timestamp", at),
            ("turnIndex", Js::Num(0.0)),
            ("timeline", Js::Arr(Vec::new())),
            ("streaming", Js::Bool(streaming)),
        ]);
        insert_process_json(database, &text(&chat), &text(&Js::Arr(vec![turn]))).unwrap();
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_repo_is_idle_when_nothing_runs_or_waits_there_for_long_enough() {
        let node = Mutex::new(Node::new());
        let (dreams, database) = {
            let node = node.lock().unwrap();
            let dreams = Dreams::new(node.chats().clone(), node.queues.clone());
            (dreams, node.chats().get().unwrap())
        };
        let idle = async |min| dreams.is_idle("repo", Some(min)).await.unwrap();
        assert!(!idle(0.0).await, "it has no chats");
        chat(&database, "old", "chat", "completed", 60_000, false);
        assert!(idle(1_000.0).await);
        assert!(!idle(600_000.0).await);
        assert!(!dreams.is_idle("repo", None).await.unwrap(), "15 minutes unless set");

        let task = json!({
            "id": "a", "type": "chat", "priority": "normal", "repoId": "repo",
            "payload": { "kind": "chat", "mode": "ask", "prompt": "hi" }, "config": {},
        });
        node.lock().unwrap().send("enqueue", json!([task]));
        assert!(!idle(1_000.0).await, "a task waits");
        node.lock().unwrap().send("markStarted", json!(["a"]));
        assert!(!idle(1_000.0).await, "a task runs");
        node.lock().unwrap().send("markCompleted", json!(["a", null]));
        assert!(idle(1_000.0).await);

        chat(&database, "live", "chat", "running", 60_000, true);
        assert!(!idle(1_000.0).await, "a chat is being answered");
    }

    #[test]
    fn a_step_is_told_its_section_of_the_skill() {
        let data = tempfile::tempdir().unwrap();
        assert!(instructions(data.path(), "analyzer").unwrap_err().contains("not found"));
        let skill = data.path().join("skills").join(SKILL);
        std::fs::create_dir_all(&skill).unwrap();
        let text = "---\nname: dream\n---\n## Section: analyzer\nOne of {{dreamCardCategories}}.\n";
        std::fs::write(skill.join("SKILL.md"), text).unwrap();
        let told = instructions(data.path(), "analyzer").unwrap();
        assert_eq!(told, format!("One of {}.", DREAM_CARD_CATEGORIES.join(", ")));
        assert!(instructions(data.path(), "critic").unwrap_err().contains("\"critic\""));
    }
}
