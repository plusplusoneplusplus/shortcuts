//! One whole Copilot chat turn, run here (`COC_TURN_OWNER_COPILOT=server`).
//!
//! Ported from coc's agent `RequestRunner` and `StreamingSession`
//! (`request-runner.ts`, `streaming-session.ts`), which still run turns when
//! Node owns them; both must behave the same. A run works on a CLI connection
//! that Node opened ([`crate::copilot_turns`]). It creates or resumes the
//! session, applies the directory policy, plugins, model and mode, sends the
//! prompt, follows the session's events to the end of the turn (retrying a
//! default model the account lost on Auto) and detaches. What the CLI's
//! events mean is core's `copilot::turn`; how the session is set up is core's
//! `copilot::request` and `copilot::session_config`.
//!
//! Node keeps what only it can do: starting the CLI, reading the MCP config,
//! the CoC tool bridge, and answering the user-facing questions a run asks
//! (permission prompts behind the dangerous-command guard, ask_user, MCP
//! sign-in, the tool inventory). It reaches a run through its lines and the
//! operations documented in [`crate::copilot_turns`]. Every line goes out
//! through [`Run::emit`]; a chat's reply that is written here ([`Writes`])
//! goes into its live turn at the same moment.
//!
//! - `turn`: the session's events, the timers and the todos.
//! - `auth`: MCP servers that need a sign-in.
//! - `shells`: Stop, and the shell commands a turn leaves behind.
//!
//! One deliberate difference from Node: a CLI that exits during a turn, or a
//! hard abort, fails the turn at once. In Node it waits for its time limit.

mod auth;
mod shells;
mod turn;

use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError, Weak};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use coc_native_core::agent_rules;
use coc_native_core::codex::items::COC_LLM_TOOLS_MCP_SERVER_NAME;
use coc_native_core::copilot::request::{
    answer_outcome, permission_route, uses_streaming, AnswerOutcome, ModelFallback,
    PermissionRoute, SessionPlan, AUTO_MODEL,
};
use coc_native_core::copilot::session_config;
use coc_native_core::jsonrpc_stdio::wire::INTERNAL_ERROR;
use coc_native_core::ralph::json::Js;
use coc_native_core::sqlite::Database;
use coc_native_core::terminal_sessions::iso_string;
use serde_json::{json, Value};
use tokio::sync::{mpsc, oneshot, Notify};
use tokio::task::JoinSet;

use crate::copilot_turns::Conn;
use crate::turn_writes::LiveTurn;
use auth::AuthRouter;
use turn::{Ended, State};

const ABORTED: &str = "Request aborted";
/// How long to wait for the session's tool catalog: the runtime itself waits
/// up to 60 s for its MCP servers before the first model call.
const TOOL_INVENTORY_TIMEOUT: Duration = Duration::from_secs(65);

/// What runs share: which default models the account lost, and the sessions
/// whose Autopilot continuations were switched off.
#[derive(Clone, Default)]
pub(crate) struct Shared {
    fallback: Arc<Mutex<ModelFallback>>,
    paused: Arc<Mutex<HashSet<String>>>,
}

/// Why a question to Node has no answer.
enum AskError {
    /// The handler failed with this message.
    Failed(String),
    /// The run ended first; nobody waits for the answer any more.
    Over,
}

type Answer = Result<Js, String>;

/// The chat whose reply a run writes, and the database it is stored in.
pub(crate) struct Writes {
    pub(crate) live: Arc<LiveTurn>,
    pub(crate) database: Database,
}

/// One turn in progress.
pub(crate) struct Run {
    conn: Weak<Conn>,
    shared: Shared,
    request: Js,
    plan: SessionPlan,
    lines: mpsc::UnboundedSender<Vec<Value>>,
    writes: Option<Writes>,
    /// The reply's rows being stored; the turn ends after them.
    flushes: Mutex<JoinSet<Result<(), String>>>,
    tokio: tokio::runtime::Handle,
    /// The timers' clock.
    clock: Instant,
    state: Mutex<State>,
    /// Questions waiting for Node, by id; `None` once the run is over.
    asks: Mutex<Option<HashMap<u64, oneshot::Sender<Answer>>>>,
    auth: Option<AuthRouter>,
    /// Wakes the turn's timer loop when an earlier deadline was set.
    timers_changed: Notify,
    cancelled: Notify,
    /// Session todos are read one after another.
    todos: tokio::sync::Mutex<()>,
    /// Held while the session is detached: a turn that timed out may be
    /// detached by its timer and by its end.
    detaching: tokio::sync::Mutex<()>,
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

/// Epoch milliseconds, as `Date.now()`.
fn now_ms() -> f64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map_or(0.0, |d| d.as_millis() as f64)
}

fn text(value: &Js) -> Option<String> {
    match value {
        Js::Str(text) if !text.is_empty() => Some(text.clone()),
        _ => None,
    }
}

/// `JSON.stringify(value)`; fields that are not set are left out.
fn render(value: &Js) -> String {
    value.stringify().unwrap_or_else(|| "null".into())
}

fn number(value: &Js) -> f64 {
    match value {
        Js::Num(number) => *number,
        _ => 0.0,
    }
}

fn strings(items: &[String]) -> Js {
    Js::Arr(items.iter().map(Js::str).collect())
}

impl Run {
    /// A run of `request` (see [`crate::copilot_turns`]) on `conn`. Its lines
    /// go to `lines`; the last one is `done`.
    pub(crate) fn new(
        conn: &Arc<Conn>,
        shared: Shared,
        request: Js,
        lines: mpsc::UnboundedSender<Vec<Value>>,
        writes: Option<Writes>,
    ) -> Arc<Self> {
        let win32 = cfg!(windows) && !request.prop("inWsl").truthy();
        Arc::new(Self {
            conn: Arc::downgrade(conn),
            shared,
            plan: session_config::plan(&request, win32),
            auth: AuthRouter::of(&request),
            request,
            lines,
            writes,
            flushes: Mutex::default(),
            tokio: tokio::runtime::Handle::current(),
            clock: Instant::now(),
            state: Mutex::default(),
            asks: Mutex::new(Some(HashMap::new())),
            timers_changed: Notify::new(),
            cancelled: Notify::new(),
            todos: tokio::sync::Mutex::default(),
            detaching: tokio::sync::Mutex::default(),
        })
    }

    /// Tell Node something: the one way out of a run.
    fn emit(&self, line: Value) {
        let _ = self.lines.send(vec![line]);
    }

    /// Put a part of the reply into the chat's live turn (`put` says whether
    /// its row is due), and store the row when due, else a little later. A
    /// reply that cannot be stored when due fails the turn.
    fn write(self: &Arc<Self>, put: impl FnOnce(&LiveTurn) -> bool) {
        let Some(writes) = &self.writes else { return };
        let (live, database) = (Arc::clone(&writes.live), writes.database.clone());
        if !put(&live) {
            let _tokio = self.tokio.enter();
            return live.store_later(database);
        }
        let run = Arc::clone(self);
        let flush = async move {
            let stored = live.flush(database, true).await;
            if let Err(message) = &stored {
                run.fail_turn(message);
                let _ = run.soft_abort().await;
            }
            stored
        };
        lock(&self.flushes).spawn_on(flush, &self.tokio);
    }

    /// Reply text, for Node and for the chat's live turn.
    fn emit_chunk(self: &Arc<Self>, text: &str) {
        self.write(|live| live.chunk(text));
        self.emit(json!({ "kind": "chunk", "text": text }));
    }

    fn log(&self, level: &str, message: &str, fields: Value) {
        self.emit(json!({ "kind": "log", "level": level, "message": message, "fields": fields }));
    }

    fn flag(&self, key: &str) -> bool {
        self.request.prop(key).truthy()
    }

    fn field(&self, key: &str) -> Option<String> {
        text(&self.request.prop(key))
    }

    fn session_id(&self) -> String {
        lock(&self.state).session_id.clone()
    }

    /// Ask Node a question; `payload` is what its handler gets.
    async fn ask(&self, kind: &str, payload: &Js) -> Result<Js, AskError> {
        let (tx, rx) = oneshot::channel();
        let id = {
            let mut state = lock(&self.state);
            state.next_ask += 1;
            state.next_ask
        };
        match lock(&self.asks).as_mut() {
            Some(asks) => asks.insert(id, tx),
            None => return Err(AskError::Over),
        };
        self.emit(json!({ "kind": "ask", "id": id, "type": kind, "payload": render(payload) }));
        rx.await.map_err(|_| AskError::Over)?.map_err(AskError::Failed)
    }

    /// Node's answer to question `id`.
    pub(crate) fn answer(&self, id: u64, answer: Answer) {
        let waiting = lock(&self.asks).as_mut().and_then(|asks| asks.remove(&id));
        if let Some(waiting) = waiting {
            let _ = waiting.send(answer);
        }
    }

    /// A request on the CLI, with its parsed result.
    async fn send(&self, method: &str, params: &Js) -> Result<Js, String> {
        let not_running = || format!("Copilot CLI is not running ({method})");
        let answer = {
            let conn = self.conn.upgrade().ok_or_else(not_running)?;
            conn.request(method, &render(params)).ok_or_else(not_running)?
        };
        let result = answer.await.map_err(|_| not_running())??;
        Ok(Js::parse(&result).unwrap_or(Js::Undef))
    }

    /// `session.<path>` on this run's session.
    async fn call(&self, method: &str, params: Vec<(&str, Js)>) -> Result<Js, String> {
        let (id, detached) = {
            let state = lock(&self.state);
            (state.session_id.clone(), state.detached)
        };
        if detached {
            return Err(format!("Copilot session {id} is disconnected"));
        }
        let mut params = Js::obj(params);
        params.set("sessionId", Js::str(id));
        self.send(method, &params).await
    }

    /// Detach from the CLI session (two tries); later events are dropped.
    async fn detach(&self) -> Result<(), String> {
        let _one = self.detaching.lock().await;
        if lock(&self.state).detached {
            return Ok(());
        }
        let mut answer = Js::Undef;
        for _ in 0..2 {
            answer = self.call("session.detach", Vec::new()).await?;
            if answer.prop("success").truthy() {
                break;
            }
        }
        if !answer.prop("success").truthy() {
            let error = text(&answer.prop("error")).unwrap_or_else(|| "Unknown error".into());
            return Err(format!("Failed to disconnect session {}: {error}", self.session_id()));
        }
        lock(&self.state).detached = true;
        Ok(())
    }

    // ── What Node may do to a run ───────────────────────────────────────────

    /// The caller's signal aborted: set-up stops at its next checkpoint; a
    /// session that is set up is aborted with its shells, then detached.
    pub(crate) fn cancel(self: &Arc<Self>) {
        {
            let mut state = lock(&self.state);
            if state.cancelled {
                return;
            }
            state.cancelled = true;
            // Noted under the lock that the run's end reads it with: the
            // session is not detached before it has been told to abort.
            if state.stoppable {
                state.abort = Some(self.abort_and_detach());
            }
        }
        if let Some(auth) = &self.auth {
            auth.close();
        }
        self.cancelled.notify_waiters();
    }

    fn abort_and_detach(self: &Arc<Self>) -> tokio::task::JoinHandle<()> {
        let run = Arc::clone(self);
        self.tokio.spawn(async move {
            let _ = run.abort_with_shells(run.call("session.abort", Vec::new())).await;
            let _ = run.detach().await;
            run.fail_turn(ABORTED);
        })
    }

    /// Stop the work but keep the session: the turn ends with what it has.
    pub(crate) async fn soft_abort(self: &Arc<Self>) -> Result<(), String> {
        self.abort_with_shells(self.call("session.abort", Vec::new())).await.map(drop)
    }

    /// Leave the session at once; the turn fails.
    pub(crate) async fn hard_abort(self: &Arc<Self>) -> Result<(), String> {
        let result = self.abort_with_shells(self.detach()).await;
        self.fail_turn(ABORTED);
        result
    }

    /// The CLI is gone.
    pub(crate) fn closed(self: &Arc<Self>, reason: &str) {
        lock(&self.state).detached = true;
        self.fail_turn(reason);
    }

    // ── The run ─────────────────────────────────────────────────────────────

    /// Run the turn, detach, and send its `done` line.
    pub(crate) async fn drive(self: Arc<Self>) {
        let mut effective_model = self.field("model");
        let ended = self.turn(&mut effective_model).await;
        let flushes = std::mem::take(&mut *lock(&self.flushes));
        let stored: Result<(), String> = flushes.join_all().await.into_iter().collect();
        let result = match ended.and_then(|result| stored.map(|()| result)) {
            Ok(result) => result,
            Err(message) => {
                let state = lock(&self.state);
                Js::obj(vec![
                    ("success", Js::Bool(false)),
                    ("error", Js::str(format!("Copilot SDK error: {message}"))),
                    (
                        "sessionId",
                        if state.opened { Js::str(state.session_id.clone()) } else { Js::Undef },
                    ),
                    ("effectiveModel", Js::opt_str(effective_model.as_deref())),
                ])
            }
        };
        if let Some(auth) = &self.auth {
            auth.close();
        }
        let (opened, cancelled, abort) = {
            let mut state = lock(&self.state);
            state.stoppable = false;
            (state.opened, state.cancelled, state.abort.take())
        };
        if let Some(abort) = abort {
            let _ = abort.await;
        }
        if let Some(writes) = self.writes.as_ref().filter(|_| cancelled) {
            writes.live.settle_stopped();
        }
        if opened {
            let _ = self.detach().await;
        }
        self.forget();
        lock(&self.asks).take();
        self.emit(json!({ "kind": "done", "result": render(&result) }));
    }

    fn check_cancelled(&self) -> Result<(), String> {
        if lock(&self.state).cancelled {
            Err(ABORTED.into())
        } else {
            Ok(())
        }
    }

    async fn turn(self: &Arc<Self>, effective_model: &mut Option<String>) -> Result<Js, String> {
        self.check_cancelled()?;
        if let Some(refused) = self.open_session().await? {
            return Ok(refused);
        }
        self.apply_directory_policy().await?;
        self.isolate_plugins().await?;
        self.emit(json!({ "kind": "session", "sessionId": self.session_id() }));
        self.watch_sign_ins();
        if self.plan.set_model_after_create {
            let params = ["reasoningEffort", "contextTier"]
                .into_iter()
                .filter(|key| self.flag(key))
                .map(|key| (key, self.request.prop(key)));
            let model = [("modelId", self.request.prop("model"))];
            self.call("session.model.switchTo", model.into_iter().chain(params).collect()).await?;
        }
        // From here on a cancelled run aborts the session itself.
        let cancelled = {
            let mut state = lock(&self.state);
            state.stoppable = true;
            state.cancelled
        };
        if cancelled {
            // Here, not on a task of its own: the run's end detaches the
            // session, which hears nothing after that.
            let _ = self.abort_with_shells(self.call("session.abort", Vec::new())).await;
            return Err(ABORTED.into());
        }
        let mode = self.field("mode");
        if let Some(mode) = &mode {
            self.call("session.mode.set", vec![("mode", Js::str(mode))]).await?;
        }
        if mode.as_deref() == Some("autopilot") {
            self.resume_continuations().await;
        }
        self.emit(json!({ "kind": "running" }));
        if self.flag("wantsToolInventory") {
            self.report_tool_inventory().await?;
        }

        let model = self.field("model");
        let is_default = self.flag("modelIsDefault");
        if lock(&self.shared.fallback).start_on_auto(model.as_deref(), is_default) {
            self.switch_to_auto(effective_model).await?;
        }
        let ended = match self.run_turn().await {
            Err(error)
                if lock(&self.shared.fallback).retry_on_auto(
                    model.as_deref(),
                    is_default,
                    effective_model.as_deref(),
                    &error,
                ) =>
            {
                // The turn never started on a default model the account lost.
                self.check_cancelled()?;
                self.log(
                    "warn",
                    "Copilot default model is not available; using Auto",
                    json!({ "model": model, "error": error }),
                );
                self.switch_to_auto(effective_model).await?;
                self.run_turn().await?
            }
            ended => ended?,
        };
        Ok(self.result(ended, effective_model.as_deref()))
    }

    fn result(&self, ended: Ended, effective_model: Option<&str>) -> Js {
        let parsed = |json: Option<String>| json.and_then(|j| Js::parse(&j)).unwrap_or(Js::Undef);
        let outcome = answer_outcome(ended.response.is_empty(), ended.turn_count);
        let replied = outcome != AnswerOutcome::NoResponse;
        let state = lock(&self.state);
        // Only a followed turn reports its tool calls.
        let calls = state.records.to_json().filter(|_| ended.streamed).map(|c| c.stringify());
        Js::obj(vec![
            ("success", Js::Bool(replied)),
            ("response", if replied { Js::Str(ended.response) } else { Js::Undef }),
            ("error", Js::opt_str((!replied).then_some("No response received from Copilot SDK"))),
            ("sessionId", Js::str(state.session_id.clone())),
            ("effectiveModel", Js::opt_str(effective_model)),
            ("tokenUsage", parsed(ended.token_usage)),
            ("toolCalls", parsed(calls)),
            ("userMessageEventId", Js::opt_str(ended.user_message_event_id.as_deref())),
        ])
    }

    async fn switch_to_auto(&self, effective_model: &mut Option<String>) -> Result<(), String> {
        self.call("session.model.switchTo", vec![("modelId", Js::str(AUTO_MODEL))]).await?;
        *effective_model = Some(AUTO_MODEL.to_owned());
        Ok(())
    }

    // ── Session set-up ──────────────────────────────────────────────────────

    /// Resume or create the session. `Some` is the final result of a strict
    /// resume that failed.
    async fn open_session(self: &Arc<Self>) -> Result<Option<Js>, String> {
        let new_id = || uuid::Uuid::new_v4().to_string();
        let Some(resumed) = self.field("sessionId") else {
            self.open("session.create", new_id()).await?;
            return Ok(None);
        };
        let Err(error) = self.open("session.resume", resumed.clone()).await else {
            return Ok(None);
        };
        let fields = json!({ "oldSessionId": resumed, "error": error });
        if self.flag("strictSessionResume") {
            let message = "Session resume failed — strict resume forbids createSession fallback";
            self.log("error", message, fields);
            return Ok(Some(Js::obj(vec![
                ("success", Js::Bool(false)),
                ("error", Js::str(format!("Session resume failed: {error}"))),
                ("sessionId", Js::str(resumed)),
                ("effectiveModel", self.request.prop("model")),
            ])));
        }
        self.log(
            "error",
            "Session resume failed — falling back to createSession (conversation history lost)",
            fields,
        );
        self.open("session.create", new_id()).await?;
        Ok(None)
    }

    async fn open(self: &Arc<Self>, method: &str, id: String) -> Result<(), String> {
        // Registered before the request, so events sent while it runs reach us.
        lock(&self.state).session_id.clone_from(&id);
        if let Some(conn) = self.conn.upgrade() {
            conn.follow(&id, Arc::clone(self));
        }
        let opened = self.request_session(method, &id).await;
        match opened {
            Ok(()) => lock(&self.state).opened = true,
            Err(_) => self.forget(),
        }
        opened
    }

    async fn request_session(&self, method: &str, id: &str) -> Result<(), String> {
        let params = agent_rules::run(
            "copilot.sessionParams",
            &Js::obj(vec![
                ("sessionId", Js::str(id)),
                ("config", session_config::session_config(&self.request, &self.plan)),
                ("requestPermission", Js::Bool(true)),
                ("requestUserInput", Js::Bool(self.flag("wantsUserInput"))),
            ]),
        )?;
        let answer = self.send(method, &params).await?;
        match text(&answer.prop("sessionId")) {
            None => return Err(format!("{method} response did not include a sessionId")),
            Some(got) if got != id => {
                return Err(format!(
                    "{method} returned sessionId {got} but the caller requested {id}"
                ));
            }
            Some(_) => {}
        }
        if self.flag("wantsMcpAuth") {
            let event = vec![("eventType", Js::str("mcp.oauth_required"))];
            self.call("session.eventLog.registerInterest", event).await?;
        }
        Ok(())
    }

    /// Stop getting the session's events.
    fn forget(self: &Arc<Self>) {
        if let Some(conn) = self.conn.upgrade() {
            conn.unfollow(&self.session_id(), self);
        }
    }

    async fn apply_directory_policy(&self) -> Result<(), String> {
        for path in &self.plan.allow_paths {
            let added = self.call("session.permissions.paths.add", vec![("path", Js::str(path))]);
            if !added.await?.prop("success").truthy() {
                return Err(format!(
                    "Failed to apply directory access policy: could not allow \"{path}\""
                ));
            }
        }
        let Some(sandbox) = &self.plan.sandbox else { return Ok(()) };
        let filesystem = Js::obj(vec![
            ("readwritePaths", strings(&sandbox.readwrite_paths)),
            ("readonlyPaths", strings(&sandbox.readonly_paths)),
        ]);
        let config = Js::obj(vec![
            ("enabled", Js::Bool(true)),
            ("addCurrentWorkingDirectory", Js::Bool(true)),
            ("userPolicy", Js::obj(vec![("filesystem", filesystem)])),
        ]);
        let updated = self.call("session.options.update", vec![("sandboxConfig", config)]).await?;
        if !updated.prop("success").truthy() {
            return Err("Failed to apply directory access policy: Copilot sandbox update was \
                        rejected"
                .into());
        }
        Ok(())
    }

    /// With plugins CoC manages, drop the ones the CLI installed itself.
    async fn isolate_plugins(&self) -> Result<(), String> {
        if !self.plan.isolate_plugins {
            return Ok(());
        }
        let none = vec![("installedPlugins", Js::Arr(Vec::new()))];
        if !self.call("session.options.update", none).await?.prop("success").truthy() {
            return Err("Failed to turn off natively installed Copilot plugins".into());
        }
        Ok(())
    }

    /// Switch Autopilot's continuations back on when an earlier turn of this
    /// session switched them off.
    async fn resume_continuations(&self) {
        if lock(&self.shared.paused).remove(&self.session_id()) {
            let _ = self.set_continuation(true).await;
        }
    }

    async fn set_continuation(&self, enabled: bool) -> Result<Js, String> {
        let autopilot = Js::obj(vec![("continuationEnabled", Js::Bool(enabled))]);
        self.call("session.options.update", vec![("autopilot", autopilot)]).await
    }

    async fn report_tool_inventory(&self) -> Result<(), String> {
        let cancelled = self.cancelled.notified();
        let read = async {
            self.check_cancelled()?;
            self.call("session.tools.initializeAndValidate", Vec::new()).await?;
            self.call("session.tools.getCurrentMetadata", Vec::new()).await
        };
        let metadata = tokio::select! {
            read = tokio::time::timeout(TOOL_INVENTORY_TIMEOUT, read) => read.ok().and_then(Result::ok),
            () = cancelled => None,
        };
        // An error may carry credentials or commands: say only "unavailable".
        let captured_at = ("capturedAt", Js::str(iso_string(now_ms())));
        let inventory = match metadata {
            Some(metadata) => agent_rules::run(
                "inventory.copilot",
                &Js::obj(vec![("tools", metadata.prop("tools")), captured_at]),
            ),
            None => agent_rules::run(
                "inventory.unavailable",
                &Js::obj(vec![("provider", Js::str("copilot")), captured_at]),
            ),
        }?;
        self.check_cancelled()?;
        match self.ask("inventory", &inventory).await {
            Err(AskError::Failed(message)) => return Err(message),
            Err(AskError::Over) => return Err(ABORTED.into()),
            Ok(_) => {}
        }
        self.check_cancelled()
    }

    // ── Questions from the CLI ──────────────────────────────────────────────

    /// `permission.requested`: decide, or ask Node, and answer the CLI.
    fn on_permission(self: &Arc<Self>, data: Js) {
        let run = Arc::clone(self);
        self.tokio.spawn(async move {
            let request_id = data.prop("requestId");
            let answered = match run.decide_permission(&data).await {
                Ok(outcome) => {
                    let (result, context) = if outcome.prop("kind") == Js::str("attributed") {
                        (outcome.prop("result"), outcome.prop("decisionContext"))
                    } else {
                        (outcome, Js::Undef)
                    };
                    if result.prop("kind") == Js::str("no-result") {
                        return;
                    }
                    run.answer_permission(&request_id, result, context).await
                }
                Err(AskError::Over) => return,
                Err(AskError::Failed(message)) => Err(message),
            };
            if answered.is_err() {
                let unavailable = Js::obj(vec![("kind", Js::str("user-not-available"))]);
                let _ = run.answer_permission(&request_id, unavailable, Js::Undef).await;
            }
        });
    }

    async fn decide_permission(&self, data: &Js) -> Result<Js, AskError> {
        let request = data.prop("permissionRequest");
        let is_coc_tool = request.prop("kind") == Js::str("mcp")
            && request.prop("serverName") == Js::str(COC_LLM_TOOLS_MCP_SERVER_NAME);
        let read_only =
            matches!(self.request.prop("readOnlyDirectories"), Js::Arr(roots) if !roots.is_empty());
        let bypass = request.prop("requestSandboxBypass").truthy();
        let kind = |kind: &str| Js::obj(vec![("kind", Js::str(kind))]);
        let outcome = match permission_route(is_coc_tool, read_only, bypass) {
            PermissionRoute::ApproveOnce => kind("approve-once"),
            PermissionRoute::Reject => kind("reject"),
            PermissionRoute::Handler => {
                let invocation = Js::obj(vec![
                    ("sessionId", Js::str(self.session_id())),
                    ("managedSettingsEnabled", Js::Bool(false)),
                    ("promptRequest", data.prop("promptRequest")),
                    ("assistedApprovalAssessment", data.prop("assistedApprovalAssessment")),
                    ("programToolCallId", data.prop("programToolCallId")),
                ]);
                let question =
                    Js::obj(vec![("request", request.clone()), ("invocation", invocation)]);
                self.ask("permission", &question).await?
            }
        };
        let decision = text(&outcome.prop("kind")).unwrap_or_default();
        lock(&self.state).records.permission(&turn::to_json(&request), &decision, now_ms());
        Ok(outcome)
    }

    async fn answer_permission(&self, id: &Js, result: Js, context: Js) -> Result<Js, String> {
        self.call(
            "session.permissions.handlePendingPermissionRequest",
            vec![("requestId", id.clone()), ("result", result), ("decisionContext", context)],
        )
        .await
    }

    /// `userInput.request` (ask_user): Node's handler answers it.
    pub(crate) fn on_user_input(self: &Arc<Self>, rpc_id: String, params: Js) {
        let run = Arc::clone(self);
        self.tokio.spawn(async move {
            let answer = if !matches!(params.prop("question"), Js::Str(_)) {
                Err(AskError::Failed("Invalid user input request payload".into()))
            } else if !run.flag("wantsUserInput") {
                Err(AskError::Failed("User input requested but no handler registered".into()))
            } else {
                let keys = ["question", "choices", "allowFreeform", "requestId"];
                let request = keys.into_iter().map(|key| (key, params.prop(key))).collect();
                let invocation = Js::obj(vec![("sessionId", params.prop("sessionId"))]);
                let question =
                    Js::obj(vec![("request", Js::obj(request)), ("invocation", invocation)]);
                run.ask("userInput", &question).await
            };
            let Some(conn) = run.conn.upgrade() else { return };
            match answer {
                Ok(answer) => conn.respond(&rpc_id, &render(&answer)),
                Err(AskError::Failed(message)) => {
                    conn.respond_error(&rpc_id, INTERNAL_ERROR, &message);
                }
                Err(AskError::Over) => {}
            }
        });
    }

    /// Whether the turn is followed event by event.
    fn streams(&self) -> bool {
        uses_streaming(
            self.flag("streaming"),
            self.flag("wantsChunks"),
            number(&self.request.prop("timeoutMs")),
        )
    }
}
