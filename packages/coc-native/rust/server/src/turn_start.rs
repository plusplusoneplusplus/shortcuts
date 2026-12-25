//! What is around a chat's turn when no Node server runs
//! (`without_node`): the stream `run-task` and the queries `turn-event` and
//! `turn-ended` that [`crate::turns`] and [`crate::chat_runner`] have for Node.
//! Its rules are those of coc's `server/executors/process-lifecycle-runner.ts`
//! and `server/executors/server-turns.ts`.
//!
//! [`TurnStarts::run`] finishes the record of the chat that
//! [`crate::own_queues`] stored with its task, adds the user's message and hands
//! the turn over. Then it waits for the turn's end, and settles a chat whose turn
//! ended without saying so in the database. What a later message of a chat needs
//! before and after its turn is in `follow_up`; a task that runs a script is in
//! `script`; what a plan needs whose repo waits for its pull request is in
//! `plan_gate`.
//!
//! A dream's task is in `dream`.

mod dream;
mod follow_up;
mod plan_gate;
mod script;

pub(crate) use follow_up::came_since;

use std::collections::HashMap;
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};

use coc_native_core::agent_rules::{self, models};
use coc_native_core::dreams::{iso_from_millis, now_millis};
use coc_native_core::executors::process_lifecycle::{as_plan_file_path, settled_status, Outcome};
use coc_native_core::executors::{chat_mode, prompt_text};
use coc_native_core::mcp_oauth::RegisterMcpOAuthInput;
use coc_native_core::messaging::job_ledger::is_job_origin;
use coc_native_core::preferences::Val;
use coc_native_core::queue_ops::create::{
    chat_mode as known_mode, provider as known_provider, settle_auto_tier,
};
use coc_native_core::ralph::json::Js;
use coc_native_core::sqlite::{Database, Result as Stored};
use coc_native_core::store::process_ops::{
    append_turn, get_process_head_json, get_process_json, insert_process_json, update_process_json,
};
use coc_native_core::store::tool_inventory::{
    begin_turn, ensure_tool_inventory_table, record_inventory, InventoryTurn,
};
use coc_native_core::{shared_chat, shared_runtime};
use serde::Deserialize;
use serde_json::{json, Value};
use tokio::sync::{mpsc, oneshot};

use crate::chat_database::ChatDatabase;
use crate::chat_delivery::{ChatDelivery, ChatLocks};
use crate::chat_messages::values::{is_true, object, slice, string, text};
use crate::live_config::LiveConfig;
use crate::mcp_sign_ins::McpSignIns;
use crate::own_dreams::DREAM_RUN;
use crate::own_mcp_servers::{signs_in, tell};
use crate::own_providers::OwnProviders;
use crate::running_work::RunningWork;
use crate::services::queue_rows::QUEUE_PREFIX;
use crate::services::sandbox_thread_asks::relay_sender;
use crate::shell_scripts::ShellScripts;
use crate::stores::Stores;
use crate::task_queues::TaskQueues;
use crate::turn_after::TurnAfter;
use crate::turn_context::{self, TurnPlaces};
use crate::turn_end::{blocking, now_iso, ordered, spread, to_value};
use crate::turn_prompt::first_style;
use crate::turn_settings::sent_images;
use crate::turn_writes;

const PROMPT_PREVIEW: usize = 200;
const TURN_FAILED: &str = "The turn failed in coc-server";

/// The turns that run now.
#[derive(Clone)]
pub struct TurnStarts(Arc<Inner>);

struct Inner {
    chats: ChatDatabase,
    queues: TaskQueues,
    settings: LiveConfig,
    locks: ChatLocks,
    running_work: Option<RunningWork>,
    sign_ins: Option<McpSignIns>,
    after: Option<TurnAfter>,
    scripts: ShellScripts,
    data_dir: String,
    places: TurnPlaces,
    providers: Arc<OwnProviders>,
    /// By task.
    turns: Mutex<HashMap<String, Begun>>,
}

/// A turn that was handed over.
struct Begun {
    chat: String,
    ended: Option<oneshot::Sender<End>>,
    tools: InventoryTurn,
    /// The task's, with what is known by now.
    payload: Js,
    /// The chat's metadata before a later message changed it.
    metadata: Option<Js>,
}

/// What a task that began comes to.
enum Start {
    Turn(Box<Begun>),
    /// Nothing is left to do for it, which is its result.
    Done(Option<&'static str>),
    Stopped,
}

/// How a turn ended (coc's `ServerTurnEnd`).
#[derive(Clone, Debug, Deserialize, PartialEq)]
#[serde(tag = "outcome", rename_all = "camelCase")]
enum End {
    #[serde(rename_all = "camelCase")]
    Done {
        response: Option<String>,
        session_id: Option<String>,
    },
    Failed {
        message: Option<String>,
    },
    Cancelled,
}

/// A task that its queue has started.
#[derive(Clone)]
pub struct Started {
    queue: u64,
    folder: String,
    task: Js,
    id: String,
    chat: String,
}

/// What a new chat's record and turns come to.
struct Plan {
    /// Every field but `id`.
    record: Vec<(&'static str, Js)>,
    turns: Vec<Js>,
    provider: String,
}

/// Takes a turn out of the ones that run when its task is over.
struct Handed<'a>(&'a Inner, &'a str);

impl Drop for Handed<'_> {
    fn drop(&mut self) {
        self.0.turns().remove(self.1);
    }
}

fn needs_node(what: &str) -> String {
    format!("this CoC server runs without Node, which {what} still need")
}

fn failed(message: &str) -> Value {
    json!({ "outcome": "failed", "message": message })
}

fn done(result: Option<Value>) -> Value {
    json!({ "outcome": "done", "result": result.map(|result| result.to_string()) })
}

fn cancelled() -> Value {
    json!({ "outcome": "cancelled" })
}

impl TurnStarts {
    /// `None` unless this process owns the queues and the chats.
    pub fn new(
        stores: &Stores,
        data_dir: &str,
        places: TurnPlaces,
        providers: Arc<OwnProviders>,
    ) -> Option<Self> {
        Some(Self(Arc::new(Inner {
            chats: stores.chats.clone()?,
            queues: stores.queue.clone()?,
            settings: stores.settings.clone()?,
            locks: stores.chat_delivery.as_ref().map(ChatDelivery::locks).unwrap_or_default(),
            running_work: stores.running_work.clone(),
            sign_ins: stores.mcp_sign_ins.clone(),
            after: stores.turn_after.clone(),
            scripts: stores.shell_scripts.clone(),
            data_dir: data_dir.to_owned(),
            places,
            providers,
            turns: Mutex::default(),
        })))
    }

    /// The answer to the query `name`; `None` for one that isn't about turns.
    pub async fn answer(&self, name: &str, body: &Value) -> Option<Result<Option<Value>, String>> {
        Some(match name {
            "turn-context" => {
                let own = &self.0;
                turn_context::answer(&own.settings, &own.data_dir, &own.places, body).await
            }
            "turn-event" => self.0.event(body).await,
            "turn-ended" => Ok(self.0.ended(body)),
            _ => return None,
        })
    }

    /// Run the task that `body` of `run-task` names, to its end: `lines` gets the
    /// lines of the stream, and `changed` hears of the chat when it changed.
    pub async fn run(
        &self,
        body: &Value,
        lines: mpsc::UnboundedSender<Value>,
        changed: impl Fn(&str) + Send,
    ) {
        let end = match self.0.started(body) {
            Some(started) => {
                let end = self.0.run_gated(&started, &lines, &changed).await;
                self.0.clean(&started);
                changed(&started.chat);
                end
            }
            // Stopped meanwhile.
            None => {
                if let Some(stopped) = self.0.task(body) {
                    self.0.stopped(&stopped).await;
                    self.0.clean(&stopped);
                    changed(&stopped.chat);
                }
                cancelled()
            }
        };
        let _ = lines.send(end);
    }
}

impl Inner {
    fn turns(&self) -> MutexGuard<'_, HashMap<String, Begun>> {
        self.turns.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// Where the sign-ins that a turn's MCP servers want are kept, when the
    /// settings let CoC sign in to them.
    fn sign_ins(&self) -> Option<&McpSignIns> {
        let on = self.settings.snapshot().is_some_and(|settings| signs_in(&settings.config));
        self.sign_ins.as_ref().filter(|_| on)
    }

    fn database(&self) -> Result<Database, String> {
        turn_writes::TurnWrites::database(&self.chats)
    }

    /// The task, while it runs.
    fn started(&self, body: &Value) -> Option<Started> {
        self.task(body).filter(|found| text(&found.task, "status") == "running")
    }

    fn task(&self, body: &Value) -> Option<Started> {
        let (queue, id) = (body["queue"].as_u64()?, body["task"].as_str()?);
        let found = self.queues.read(Some(queue), |queue| {
            queue.tasks.task(id).map(|task| (task.clone(), queue.root_path.to_owned()))
        });
        let (task, folder) = found.into_iter().flatten().next()?;
        let chat = match text(&task.prop("payload"), "processId") {
            "" => format!("{QUEUE_PREFIX}{id}"),
            chat => chat.to_owned(),
        };
        Some(Started { queue, folder, task, id: id.to_owned(), chat })
    }

    fn still_runs(&self, started: &Started) -> bool {
        self.started(&json!({ "queue": started.queue, "task": started.id })).is_some()
    }

    async fn run(
        &self,
        started: &Started,
        lines: &mpsc::UnboundedSender<Value>,
        changed: &(impl Fn(&str) + Send),
    ) -> Value {
        let payload = started.task.prop("payload");
        let kind = text(&payload, "kind");
        if kind == DREAM_RUN {
            return self.dream(started, lines).await;
        }
        if kind == "run-script" {
            return self.run_script(started, changed).await;
        }
        if kind != "chat" {
            return failed(&needs_node(&format!("tasks of the kind '{kind}'")));
        }
        let later = started.later();
        let picked = if later { Ok(None) } else { self.pick_provider(started).await };
        let started = picked.as_ref().ok().and_then(Option::as_ref).unwrap_or(started);
        let start = match &picked {
            Err(error) => Err(error.clone()),
            Ok(_) if later => self.begin_later(started).await,
            Ok(_) => self.begin(started).await,
        };
        let begun = match start {
            Ok(Start::Turn(begun)) => begun,
            Ok(Start::Done(result)) => return done(result.map(|result| json!(result))),
            Ok(Start::Stopped) => {
                self.stopped(started).await;
                return cancelled();
            }
            Err(message) => {
                let kept = match later {
                    true => self.fail_later(started, &message).await,
                    false => self.keep_unstarted(started, &message).await,
                };
                if let Err(error) = kept {
                    eprintln!("[coc-server] could not record the failed start of a chat: {error}");
                }
                return failed(&message);
            }
        };
        let (ended, end) = oneshot::channel();
        // As JSON text, which keeps the keys in this order.
        let payload =
            begun.payload.spread(vec![("provider", Js::str(&*begun.tools.provider))]).stringify();
        let metadata = begun.metadata.as_ref().map(to_value);
        self.turns().insert(started.id.clone(), Begun { ended: Some(ended), ..*begun });
        let _handed = Handed(self, &started.id);
        changed(&started.chat);
        let _ = lines.send(json!({ "turn": {
            "processId": started.chat,
            "metadata": metadata,
            "enqueuedAt": to_value(&started.task.prop("createdAt")),
            "signIns": self.sign_ins().is_some(),
            "payload": payload,
            "config": started.task.prop("config").stringify().unwrap_or_else(|| "{}".to_owned()),
        }}));
        let end = tokio::select! {
            end = end => end.ok(),
            // The queue's side broke off.
            () = lines.closed() => None,
        };
        let end = end.unwrap_or(End::Failed { message: None });
        // The chat is idle now: its line names what the turn left running, as
        // Node's end of a turn does.
        if let Some(work) = &self.running_work {
            work.turn_ended(&started.chat).await;
        }
        if later {
            return self.end_later(started, end).await;
        }
        match end {
            // The reply and the chat's state are stored by then.
            End::Done { response, session_id } => {
                done(Some(json!({ "response": response, "sessionId": session_id })))
            }
            End::Cancelled => cancelled(),
            End::Failed { message } => {
                let message = message.unwrap_or_else(|| TURN_FAILED.to_owned());
                if let Err(error) = self.settle(started, &message).await {
                    eprintln!("[coc-server] could not record the failed turn of a chat: {error}");
                }
                failed(&message)
            }
        }
    }

    /// Choose the provider of a new chat that leaves it to CoC, with the model
    /// of its effort tier, and store them with its task (coc's
    /// `resolveExecutionProvider`). `None` for a chat that has its provider.
    async fn pick_provider(&self, started: &Started) -> Result<Option<Started>, String> {
        let mut payload = started.task.prop("payload");
        let context = payload.prop("context");
        let asked = is_true(&context.prop("autoProviderRouting"), "requested");
        if !asked || known_provider(&payload.prop("provider")).is_some() {
            return Ok(None);
        }
        let picked = Js::from_value(&self.providers.pick().await?);
        let named = picked.prop("provider");
        let provider = known_provider(&named)
            .ok_or_else(|| format!("CoC does not know the provider {}", named.js_string()))?;
        let mut routing = vec![("requested", Js::Bool(true))];
        for key in
            ["selectedByAuto", "provider", "fallbackUsed", "warnings", "decisions", "fallback"]
        {
            routing.push((key, picked.prop(key)));
        }
        payload.set("provider", Js::str(provider));
        let routing = Js::obj(routing);
        payload.set("context", context.spread(vec![("autoProviderRouting", routing)]));

        let settings = self.settings.snapshot().ok_or("the settings are not open")?.config;
        let of = settings.prop("models").prop("providers").prop(provider);
        // Why there is no list is the turn's to report.
        let models = self.providers.models(provider).await.unwrap_or_default();
        let models = (!models.is_empty()).then(|| Js::Arr(models.to_vec()));
        let mut config = started.task.prop("config");
        settle_auto_tier(&mut config, provider, &of.prop("effortTiers"), models.as_ref())?;

        let mut task = started.task.clone();
        task.set("payload", payload.clone());
        task.set("config", config.clone());
        let chosen = Js::obj(vec![("payload", payload), ("config", config)]);
        self.queues.make(started.queue, "amendTask", &[Js::str(&*started.id), chosen])?;
        Ok(Some(Started { task, ..started.clone() }))
    }

    /// Do what comes before a chat's first turn.
    async fn begin(&self, started: &Started) -> Result<Start, String> {
        let database = self.database()?;
        let config = self.settings.snapshot().ok_or("the settings are not open")?.config;
        let (task, folder) = (started.task.clone(), started.folder.clone());
        let of = database.clone();
        let plan = tokio::task::spawn_blocking(move || plan(&of, &config, &task, &folder)).await;
        let plan = plan.map_err(|error| error.to_string())??;
        let _held = self.locks.hold(&started.chat).await;
        if !self.still_runs(started) {
            return Ok(Start::Stopped);
        }
        let workspace = plan.record.iter().find(|(key, _)| *key == "metadata");
        let workspace = workspace.map(|(_, metadata)| text(metadata, "workspaceId").to_owned());
        let mut tools =
            tools_of(&started.chat, &workspace.unwrap_or_default(), plan.provider.clone(), 0.0);
        let (chat, task) = (started.chat.clone(), started.id.clone());
        let agent = text(&started.task.prop("payload"), "kind") == "chat";
        let tools = blocking(&database, "the start of a chat", move |database| {
            ensure_tool_inventory_table(database)?;
            database.transaction(|| {
                tools.turn_index = register(database, &chat, &task, plan)? as f64;
                if agent {
                    begin_turn(database, &tools)?;
                }
                Ok(tools)
            })
        });
        let tools = tools.await?;
        let named = Js::obj(vec![("processId", Js::str(&*started.chat))]);
        self.queues.make(started.queue, "amendTask", &[Js::str(&*started.id), named])?;
        let (chat, payload) = (started.chat.clone(), started.task.prop("payload"));
        Ok(Start::Turn(Box::new(Begun { chat, ended: None, tools, payload, metadata: None })))
    }

    /// Keep the message of a chat that failed before its first turn, so that it
    /// can still be opened and continued (coc's `keepUnstartedChatFailure`).
    async fn keep_unstarted(&self, started: &Started, message: &str) -> Result<(), String> {
        let database = self.database()?;
        let _held = self.locks.hold(&started.chat).await;
        if !self.still_runs(started) {
            return Ok(());
        }
        let (chat, task, error) = (started.chat.clone(), started.task.clone(), message.to_owned());
        blocking(&database, "a chat that could not start", move |database| {
            database.transaction(|| keep_failure(database, &chat, &task, &error))
        })
        .await
    }

    /// Fail the chat, unless its turn already said how it ended.
    async fn settle(&self, started: &Started, message: &str) -> Result<(), String> {
        let database = self.database()?;
        let stopped = !self.still_runs(started);
        let (chat, message) = (started.chat.clone(), message.to_owned());
        blocking(&database, "the end of a turn", move |database| {
            database.transaction(|| {
                let Some(head) = head(database, &chat)? else { return Ok(()) };
                let status = settled_status(Outcome::Failure, string(&head, "status"), stopped);
                let Some(status) = status else { return Ok(()) };
                let mut fields = vec![("status", Js::str(status)), ("endTime", now_iso())];
                if status == "failed" {
                    fields.push(("error", Js::Str(message)));
                }
                update(database, &chat, fields)
            })
        })
        .await
    }

    /// `turn-ended` `{task, end}`
    fn ended(&self, body: &Value) -> Option<Value> {
        let task = body["task"].as_str()?;
        let end = End::deserialize(&body["end"]).ok()?;
        let ended = self.turns().get_mut(task).and_then(|turn| turn.ended.take());
        if let Some(ended) = ended {
            let _ = ended.send(end);
        }
        Some(json!({}))
    }

    /// `turn-event` `{task, event}`: what a turn leaves to who runs its task.
    async fn event(&self, body: &Value) -> Result<Option<Value>, String> {
        let event = &body["event"];
        let (Some(task), Some(kind)) = (body["task"].as_str(), event["kind"].as_str()) else {
            return Ok(None);
        };
        let turn = self
            .turns()
            .get(task)
            .map(|turn| (turn.chat.clone(), turn.tools.clone(), turn.metadata.is_some()));
        let Some((chat, tools, later)) = turn else { return Ok(Some(json!({}))) };
        let value = event["value"].clone();
        match kind {
            "prepared" => {
                if let Some(prompt) = event["systemPrompt"].as_str().filter(|text| !text.is_empty())
                {
                    let prompt = Js::str(prompt);
                    self.note(&chat, move |metadata| {
                        Some(spread(metadata, vec![("systemPrompt", prompt)]))
                    })
                    .await?;
                }
                if let Some(effort) = event.get("chatEffort").filter(|_| later) {
                    let effort = Js::from_value(effort);
                    self.note(&chat, move |metadata| follow_up::with_effort(metadata, effort))
                        .await?;
                }
            }
            "tools" => {
                let record = move |database: &Database| {
                    record_inventory(database, &tools, &value.to_string(), &[])
                };
                blocking(&self.database()?, "a turn's tools", record).await?;
            }
            // Commands that go on once the turn has ended.
            "backgroundTasks" if value["afterTurn"] == true => {
                if let Some(work) = &self.running_work {
                    work.left(&chat, &value["backgroundShells"]);
                }
            }
            "backgroundTasks" => self.background(&chat, &value).await?,
            // An MCP server wants a sign-in: the pages offer it, and the message
            // is sent again after it.
            "signIn" => {
                let message = self.turns().get(task).and_then(|turn| {
                    let message = string(&turn.payload, "prompt").map(str::to_owned);
                    message.filter(|message| !message.is_empty())
                });
                if let Some(sign_ins) = self.sign_ins() {
                    let given = |key: &str| value[key].as_str().map(str::to_owned);
                    let entry = sign_ins.add(RegisterMcpOAuthInput {
                        request_id: given("requestId"),
                        server_name: given("serverName").unwrap_or_default(),
                        server_url: given("serverUrl").unwrap_or_default(),
                        authorization_url: given("authorizationUrl"),
                        workspace_id: Some(tools.workspace_id).filter(|repo| !repo.is_empty()),
                        process_id: Some(chat),
                        original_message: message,
                        ..Default::default()
                    });
                    tell(&self.chats, "mcp-oauth-required", &entry);
                }
            }
            _ => {}
        }
        Ok(Some(json!({})))
    }

    /// Show what the agent has running beside its reply.
    async fn background(&self, chat: &str, tasks: &Value) -> Result<(), String> {
        let some = tasks["backgroundTotalActive"].as_f64() > Some(0.0);
        let idle = some && tasks["agentIdle"] == true;
        if let Some(live) = self.chats.live_turns().get(chat) {
            let mut event = vec![("type", Js::str("background-tasks"))];
            for key in [
                "backgroundAgents",
                "backgroundShells",
                "backgroundTotalActive",
                "backgroundWaitingForDrain",
            ] {
                event.push((key, tasks.get(key).map_or(Js::Undef, Js::from_value)));
            }
            if idle {
                event.push(("backgroundAgentIdle", Js::Bool(true)));
            }
            live.publish(Js::obj(event));
        }
        // Lists say that the reply is there and something still runs.
        let all = ["backgroundShells", "backgroundAgents"].map(|key| tasks[key].as_array());
        let all: Vec<Value> = all.into_iter().flatten().flatten().cloned().collect();
        let line = match idle {
            true => residual("formatResidualTasksStatus", &json!(all))?,
            false => Value::Null,
        };
        let line: Option<Vec<u16>> = serde_json::from_value(line).ok();
        let line = line.map(|units| String::from_utf16_lossy(&units));
        self.note(chat, move |metadata| {
            let shown = metadata.prop("liveStatus").prop("text");
            let now = match &shown {
                Js::Str(shown) => Some(shown),
                _ => None,
            };
            if now == line.as_ref() {
                return None;
            }
            let mut changed = metadata.clone();
            match &line {
                Some(line) => changed.set(
                    "liveStatus",
                    Js::obj(vec![("text", Js::str(&**line)), ("at", now_iso())]),
                ),
                // Only its own line goes away with the tasks.
                None if now.is_some_and(|now| {
                    residual("isResidualTasksStatus", &json!(now)) == Ok(Value::Bool(true))
                }) =>
                {
                    changed.remove("liveStatus")
                }
                None => return None,
            }
            Some(changed)
        })
        .await
    }

    /// Change the metadata of `chat`, when `change` has any for it.
    async fn note(
        &self,
        chat: &str,
        change: impl FnOnce(&Js) -> Option<Js> + Send + 'static,
    ) -> Result<(), String> {
        let chat = chat.to_owned();
        blocking(&self.database()?, "a chat's state", move |database| {
            database.transaction(|| {
                let Some(head) = head(database, &chat)? else { return Ok(()) };
                match change(&head.prop("metadata")) {
                    Some(metadata) => update(database, &chat, vec![("metadata", metadata)]),
                    None => Ok(()),
                }
            })
        })
        .await
    }
}

fn tools_of(chat: &str, workspace: &str, provider: String, turn_index: f64) -> InventoryTurn {
    InventoryTurn {
        workspace_id: workspace.to_owned(),
        process_id: chat.to_owned(),
        turn_id: uuid::Uuid::new_v4().to_string(),
        turn_index,
        provider,
        started_at: iso_from_millis(now_millis()),
    }
}

fn residual(rule: &str, value: &Value) -> Result<Value, String> {
    shared_runtime::call(rule, &json!([value])).map_err(str::to_owned)
}

fn head(database: &Database, chat: &str) -> Stored<Option<Js>> {
    Ok(get_process_head_json(database, chat, false)?.as_deref().and_then(Js::parse))
}

fn update(database: &Database, chat: &str, fields: Vec<(&'static str, Js)>) -> Stored<()> {
    let (updates, keys) = ordered(fields);
    update_process_json(database, chat, &updates, &keys).map(drop)
}

/// The folder that the chat of `payload` works in; its queue's is `folder`.
fn working_folder<'a>(payload: &'a Js, folder: &'a str) -> &'a str {
    let own = ["workingDirectory", "folderPath"].map(|key| text(payload, key));
    own.into_iter().find(|own| !own.is_empty()).unwrap_or(folder)
}

/// The record and the first turns of the chat of `task`.
fn plan(database: &Database, config: &Js, task: &Js, folder: &str) -> Result<Plan, String> {
    let (payload, asked) = (task.prop("payload"), task.prop("config"));
    let context = payload.prop("context");
    let (task_value, payload_value) = (to_value(task), to_value(&payload));
    let control = task.prop("botControl");
    let (repo, workspace) = (text(task, "repoId"), text(&payload, "workspaceId"));
    if control.truthy() && (repo.is_empty() || workspace != repo) {
        return Err("Bot-controlled task requires a matching chat workspace".into());
    }

    let (own, default) = (payload.prop("provider"), config.prop("defaultProvider"));
    let named = match known_provider(&own) {
        Some(named) => named,
        None => known_provider(&default).unwrap_or("copilot"),
    };
    let model = models::resolve_for_provider(&Js::str(named), &asked.prop("model"))?;
    if is_true(&model, "coerced") {
        if is_true(&context.prop("autoProviderRouting"), "requested") {
            return Err(format!(
                "Model '{}' is not compatible with Auto-selected provider '{named}'.",
                text(&model, "requestedModel")
            ));
        }
        eprintln!(
            "[Queue] {named} does not have the model '{}'; its default is used.",
            text(&model, "requestedModel")
        );
    }
    let model = model.prop("model");
    let effort = asked.prop("reasoningEffort");
    let tier = asked.prop("afterEffortTier");
    let own_choice = is_true(&asked, "customModelEffort") && !model.is_nullish();
    let choice = own_choice.then(|| {
        let effort = if effort.is_nullish() { Js::Null } else { effort.clone() };
        Js::obj(vec![("model", model.clone()), ("reasoningEffort", effort)])
    });

    // The style goes first in the message that is shown, the mode last.
    let prompt = prompt_text::extract_prompt(Some(&task_value));
    let style = first_style(config, text(task, "type"), &payload_value);
    let shown = |inner: &str| {
        let skills = payload_value["context"].get("skills");
        let inner = prompt_text::prepend_selected_skills_directive(inner, skills, None);
        match style.as_ref().and_then(|style| style.block.as_deref()) {
            Some(block) => format!("{block}\n\n{inner}"),
            None => inner,
        }
    };
    let full = shown(&prompt);
    let directive = chat_mode::first_turn_directive_mode(Some(&task_value))
        .and_then(|mode| chat_mode::display_block(Some(&json!({ "mode": mode }))));
    let message = shown(&chat_mode::prepend_directive(&prompt, directive.as_deref()));
    let preview = shared_chat::build_prompt_preview(&full.encode_utf16().collect::<Vec<_>>());

    let mode = known_mode(&payload.prop("mode"));
    let orchestrator = is_true(&context, "orchestrator") && mode == Some("ask");
    let now = now_iso();
    let parent = context.prop("spawnedFromProcessId");
    let mut metadata = vec![
        ("type", task.prop("type")),
        ("queueTaskId", task.prop("id")),
        ("botControl", if control.truthy() { control } else { Js::Undef }),
        ("priority", task.prop("priority")),
        ("model", model.clone()),
        ("reasoningEffort", effort),
        ("afterEffortTier", if matches!(tier, Js::Str(_)) { tier } else { Js::Undef }),
        ("afterCustomModelEffort", choice.unwrap_or(Js::Undef)),
        ("mode", Js::opt_str(mode)),
        ("autoCompact", auto_compact(config, &context, orchestrator, &now)),
        ("browserMode", flag(is_true(&context, "browserMode"))),
        ("orchestrator", flag(orchestrator)),
        ("workspaceId", Js::str(if workspace.is_empty() { repo } else { workspace })),
        ("provider", Js::str(named)),
        ("planFilePath", Js::opt_str(as_plan_file_path(payload_value["context"]["files"].get(0)))),
    ];
    for key in ["workItemId", "sessionCategory", "restartedFrom"] {
        metadata.push((key, payload.prop(key)));
    }
    if let Some(note) = object(&context, "noteChat") {
        for (key, from) in
            [("notePath", "notePath"), ("noteTitle", "noteTitle"), ("noteChatScope", "scope")]
        {
            metadata.push((key, note.prop(from)));
        }
    }
    metadata.push(("ralph", present(context.prop("ralph"))));
    let group = context.prop("taskGroup");
    let is_group = ["groupId", "groupType", "role", "workspaceId"]
        .iter()
        .all(|key| !text(&group, key).trim().is_empty());
    metadata.push(("taskGroup", if is_group { group } else { Js::Undef }));
    for (key, read) in
        [("commitChat", "readCommitChatContext"), ("pullRequestChat", "readPullRequestChatContext")]
    {
        let of = &payload_value["context"][key];
        if !of.is_null() {
            let read = shared_runtime::call(read, &json!([of]))?;
            metadata.push((key, if read.is_null() { Js::Undef } else { Js::from_value(&read) }));
        }
    }
    let dream = (text(&payload, "kind") == DREAM_RUN).then(|| {
        let of = |key| payload.prop(key);
        let timeout = asked.prop("timeoutMs");
        Js::obj(vec![
            ("workspaceId", of("workspaceId")),
            ("trigger", of("trigger")),
            ("timeoutMs", timeout),
        ])
    });
    metadata.push(("dream", dream.unwrap_or(Js::Undef)));
    metadata.push(("autoProviderRouting", context.prop("autoProviderRouting")));
    metadata.push(("messagingOrigin", messaging_origin(&context.prop("messagingOrigin"))));
    metadata.push(("chatStyle", Js::opt_str(style.as_ref().map(|style| style.name.as_str()))));

    // A message from another chat shows only what that chat wrote.
    let relayed = match &parent {
        Js::Str(parent) if !parent.is_empty() => relay_sender(database, parent)?,
        _ => match object(&context, "relayFrom") {
            Some(from) if text(from, "source") == "chat" => from.clone(),
            _ => Js::Undef,
        },
    };
    let images: Vec<Js> = sent_images(&payload_value).into_iter().map(Js::Str).collect();
    let request = payload.prop("relayRequestId");
    let first = Js::obj(vec![
        ("role", Js::str("user")),
        ("content", Js::Str(if relayed.is_nullish() { message } else { prompt })),
        ("timestamp", now.clone()),
        ("timeline", Js::Arr(Vec::new())),
        ("images", if images.is_empty() { Js::Undef } else { Js::Arr(images) }),
        ("relayRequestId", if request.truthy() { request } else { Js::Undef }),
        ("turnSource", relayed),
        ("model", model.clone()),
        ("mode", Js::opt_str(mode)),
    ]);
    let mut turns = match payload.prop("resumedFrom") {
        Js::Str(earlier) if !earlier.is_empty() => history(database, &earlier)?,
        _ => Vec::new(),
    };
    turns.push(first);

    let folder = working_folder(&payload, folder);
    let window = agent_rules::run("model.contextWindow", &Js::obj(vec![("model", model)]));
    let record = vec![
        ("type", task.prop("type")),
        ("promptPreview", Js::Str(String::from_utf16_lossy(&preview))),
        ("fullPrompt", Js::Str(full)),
        ("status", Js::str("running")),
        ("startTime", now),
        ("workingDirectory", Js::str(folder)),
        (
            "tokenLimit",
            window.ok().filter(|window| matches!(window, Js::Num(_))).unwrap_or(Js::Undef),
        ),
        ("customTitle", string(&payload, "customTitle").map_or(Js::Undef, Js::str)),
        ("parentProcessId", if parent.truthy() { parent } else { Js::Undef }),
        ("metadata", Js::obj(metadata)),
    ];
    Ok(Plan { record, turns, provider: named.to_owned() })
}

fn flag(on: bool) -> Js {
    if on {
        Js::Bool(true)
    } else {
        Js::Undef
    }
}

fn present(value: Js) -> Js {
    if value.is_nullish() {
        Js::Undef
    } else {
        value
    }
}

/// The chat's own setting, or the default of a project's chat.
fn auto_compact(config: &Js, context: &Js, orchestrator: bool, now: &Js) -> Js {
    let own = context.prop("autoCompact");
    if own.truthy() {
        return own;
    }
    if !orchestrator {
        return Js::Undef;
    }
    Js::obj(vec![
        ("enabled", Js::Bool(true)),
        ("thresholdTokens", Js::Num(turn_context::orchestrator_tokens(config))),
        ("updatedAt", now.clone()),
    ])
}

/// The chat app a chat came from, for its record.
fn messaging_origin(origin: &Js) -> Js {
    let known = origin.stringify().and_then(|text| Val::parse(&text));
    if !known.is_some_and(|origin| is_job_origin(&origin)) {
        return Js::Undef;
    }
    if !origin.prop("desktopMirror").truthy() {
        return origin.clone();
    }
    Js::obj(["connector", "chatKey", "threadId"].map(|key| (key, origin.prop(key))).to_vec())
}

/// The turns of the chat that this one goes on from.
fn history(database: &Database, chat: &str) -> Result<Vec<Js>, String> {
    let earlier = get_process_json(database, chat).map_err(|error| error.to_string())?;
    let turns = earlier.as_deref().and_then(Js::parse).map(|chat| chat.prop("conversationTurns"));
    let Some(Js::Arr(turns)) = turns else { return Ok(Vec::new()) };
    Ok(turns.iter().map(|turn| turn.spread(vec![("historical", Js::Bool(true))])).collect())
}

/// Store that the chat runs, with its first turns; answers the index of the
/// reply. A retry goes on in the chat of the first attempt.
fn register(database: &Database, chat: &str, task: &str, plan: Plan) -> Stored<usize> {
    let Plan { mut record, turns, .. } = plan;
    let earlier = get_process_json(database, chat)?.as_deref().and_then(Js::parse);
    let count = |chat: &Js| match chat.prop("conversationTurns") {
        Js::Arr(turns) => turns.len(),
        _ => 0,
    };
    let Some(earlier) = earlier else {
        let id = ("id", Js::str(chat));
        let record = Js::obj(std::iter::once(id).chain(record).collect());
        let count = turns.len();
        let turns = turns.into_iter().enumerate();
        let turns = turns.map(|(at, turn)| turn.spread(vec![("turnIndex", Js::Num(at as f64))]));
        let turns = Js::Arr(turns.collect()).stringify().unwrap_or_default();
        insert_process_json(database, &record.stringify().unwrap_or_default(), &turns)?;
        return Ok(count);
    };
    let known = earlier.prop("metadata");
    let same = text(&known, "queueTaskId") == task;
    if same && !is_true(&known, "initialTurnPending") {
        let fields =
            vec![("status", Js::str("running")), ("error", Js::Undef), ("endTime", Js::Undef)];
        update(database, chat, fields)?;
        return Ok(count(&earlier));
    }
    // What was set while the chat waited stays; how it runs is this turn's.
    for (key, value) in &mut record {
        match *key {
            "startTime" | "customTitle" => *value = earlier.prop(key),
            "metadata" => {
                let mut metadata = value.clone();
                for (key, known) in known.spread_entries() {
                    metadata.set(&key, known);
                }
                metadata.remove("initialTurnPending");
                for key in ["botControl", "provider", "model", "reasoningEffort", "afterEffortTier"]
                {
                    metadata.set(key, value.prop(key));
                }
                let choice = value.prop("afterCustomModelEffort");
                if choice.truthy() {
                    metadata.set("afterCustomModelEffort", choice);
                }
                *value = metadata;
            }
            _ => {}
        }
    }
    // A restart may have cut off the copy of an earlier chat's turns.
    let stored = count(&earlier);
    let count = add_turns(database, chat, turns.into_iter().skip(stored))?;
    update(database, chat, record)?;
    Ok(stored + count)
}

fn add_turns(
    database: &Database,
    chat: &str,
    turns: impl IntoIterator<Item = Js>,
) -> Stored<usize> {
    let now = iso_from_millis(now_millis());
    let mut count = 0;
    for turn in turns {
        append_turn(database, chat, turn, &now)?;
        count += 1;
    }
    Ok(count)
}

fn keep_failure(database: &Database, chat: &str, task: &Js, error: &str) -> Stored<()> {
    let (payload, config) = (task.prop("payload"), task.prop("config"));
    let created = match task.prop("createdAt") {
        Js::Num(at) => iso_from_millis(at as i64),
        _ => iso_from_millis(now_millis()),
    };
    let prompt = text(&payload, "prompt");
    let turn = |more: (&str, Js)| {
        Js::obj(vec![
            ("role", Js::str("user")),
            ("content", Js::str(prompt)),
            ("timestamp", Js::str(&*created)),
            ("timeline", Js::Arr(Vec::new())),
            more,
        ])
    };
    let ended =
        vec![("status", Js::str("failed")), ("endTime", now_iso()), ("error", Js::str(error))];
    if let Some(known) = head(database, chat)? {
        let mut metadata = known.prop("metadata");
        if is_true(&metadata, "initialTurnPending") {
            metadata.remove("initialTurnPending");
            add_turns(database, chat, [turn(("images", payload.prop("images")))])?;
            update(database, chat, ended.into_iter().chain([("metadata", metadata)]).collect())?;
        }
        return Ok(());
    }
    let model = match config.prop("model") {
        model @ Js::Str(_) => model,
        _ => payload.prop("model"),
    };
    let long = prompt.encode_utf16().count() > PROMPT_PREVIEW;
    let preview = format!("{}{}", slice(prompt, PROMPT_PREVIEW), if long { "…" } else { "" });
    let (repo, workspace) = (text(task, "repoId"), text(&payload, "workspaceId"));
    let metadata = Js::obj(vec![
        ("type", task.prop("type")),
        ("queueTaskId", task.prop("id")),
        ("workspaceId", Js::str(if workspace.is_empty() { repo } else { workspace })),
        ("model", model.clone()),
        ("mode", payload.prop("mode")),
        ("provider", payload.prop("provider")),
    ]);
    let record = [
        ("id", Js::str(chat)),
        ("type", task.prop("type")),
        ("promptPreview", Js::Str(preview)),
        ("fullPrompt", Js::str(prompt)),
        ("startTime", Js::str(&*created)),
        ("workingDirectory", payload.prop("workingDirectory")),
        ("customTitle", payload.prop("customTitle")),
        ("parentProcessId", payload.prop("context").prop("spawnedFromProcessId")),
        ("metadata", metadata),
    ];
    let record = Js::obj(record.into_iter().chain(ended).collect());
    insert_process_json(database, &record.stringify().unwrap_or_default(), "[]")?;
    add_turns(database, chat, [turn(("model", model))]).map(drop)
}

#[cfg(test)]
mod tests;
