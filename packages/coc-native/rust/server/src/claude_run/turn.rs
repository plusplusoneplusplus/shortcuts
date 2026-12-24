//! One turn followed to its end (`sendTurn` of coc's
//! `agents/claude-sdk-service.ts`): the CLI's frames through core's
//! `ClaudeTurn`, its actions, the idle, background-drain and usage timers,
//! messages sent into the turn, Stop, and the CLI's callbacks.

use std::collections::HashMap;
use std::future::Future;
use std::sync::atomic::Ordering;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use coc_native_core::agent_turn::timers::{TurnTimers, TurnTimersConfig};
use coc_native_core::claude::options::stops_after_tool;
use coc_native_core::claude::turn::context_snapshot;
use coc_native_core::claude::{ClaudeTurn, ClaudeTurnAction};
use coc_native_core::process_tree::{capture, terminate, Snapshot, SystemHost, DEFAULT_GRACE};
use coc_native_core::shared_runtime::PROMPT_NOT_DELIVERED_REASON;
use coc_native_core::transcripts::json::Json;
use serde_json::{json, Value};
use tokio::sync::{mpsc, oneshot, watch};
use tokio::task::JoinHandle;
use tokio::time::Instant;

use super::{AskError, Handle, Out, Request, Session};
use crate::claude_turns::{lock, Query};

const ABORTED: &str = "Claude Code process aborted by user";
/// How long the stream stays quiet after the background tasks drained before
/// the turn settles: the CLI may still go on with their results.
const POST_DRAIN_GRACE: Duration = Duration::from_secs(30);
/// The least time between two context usage reads during a turn.
const USAGE_INTERVAL: Duration = Duration::from_secs(3);
/// How long a stopped CLI may end its own children.
const EXIT_GRACE: Duration = Duration::from_millis(2_500);
/// How long Stop waits for the list of the CLI's children before it kills it.
const CAPTURE_TIMEOUT: Duration = Duration::from_secs(2);
/// How long the loop sleeps when no timer is armed.
const NO_DEADLINE: Duration = Duration::from_secs(3600);

/// What a running turn can be told.
pub(super) enum Command {
    Steer { content: Value, answer: oneshot::Sender<bool> },
    StopTasks { answer: oneshot::Sender<bool> },
}

/// A finished turn: its `done` line.
#[derive(Default)]
pub(super) struct Done {
    result: Value,
    pub(super) session_id: String,
    thrown: bool,
    retry: bool,
    killed: bool,
    /// The live session's CLI was gone before the turn: run it again.
    pub(super) lost: bool,
    pub(super) live: bool,
    pub(super) closed: Vec<String>,
}

impl Done {
    fn failed(error: impl Into<String>, session_id: String) -> Self {
        let error: String = error.into();
        Self {
            result: json!({ "success": false, "error": error, "sessionId": session_id }),
            session_id,
            ..Self::default()
        }
    }

    pub(super) fn thrown(error: String, session_id: String, closed: Vec<String>) -> Self {
        Self { thrown: true, closed, ..Self::failed(error, session_id) }
    }

    pub(super) fn line(self) -> Value {
        json!({
            "kind": "done",
            "result": self.result,
            "thrown": self.thrown,
            "retry": self.retry,
            "killed": self.killed,
            "live": self.live,
            "closed": self.closed,
        })
    }
}

/// How following the frames ended.
enum End {
    /// The CLI reported a failed result.
    Failed(String),
    /// Something else went wrong, or the turn was stopped.
    Thrown(String),
    /// The CLI finished, or a live turn settled.
    Finished,
}

enum Step {
    Stop,
    Command(Command),
    Line(Option<Value>),
    Usage(Option<Json>),
    Timer,
}

struct Turn<'a> {
    request: &'a Request,
    out: &'a Arc<Out>,
    stop: watch::Receiver<bool>,
    session: Session,
    /// The turn may leave its session open.
    live: bool,
    turn: ClaudeTurn,
    clock: Instant,
    timers: TurnTimers,
    drain_at: Option<Instant>,
    post_drain_at: Option<Instant>,
    usage_at: Option<Instant>,
    usage: Option<oneshot::Receiver<Option<Json>>>,
    usage_captured: bool,
    input_ended: bool,
    /// A live turn settled: its frames end here.
    settled: bool,
    inventory_asked: bool,
    failure: Option<String>,
    aborted: bool,
    idle_timed_out: bool,
    /// The user ended a finished reply's background tasks: that is success,
    /// even if the CLI exits hard while closing.
    tasks_stopped: bool,
    /// The reply could not be stored: the turn fails, whatever the CLI says.
    unwritten: bool,
    ending: Option<JoinHandle<()>>,
    /// The CLI's open questions, by its request id.
    questions: Arc<Mutex<HashMap<String, u64>>>,
}

/// Run one turn on `session`. Gives the session's unread lines back when it
/// can stay open; else its CLI is closed.
pub(super) async fn run(
    request: &Request,
    session: Session,
    live: bool,
    handle: &Handle,
    inbox: &mut mpsc::UnboundedReceiver<Command>,
) -> (Done, Option<mpsc::UnboundedReceiver<Value>>) {
    let prompt = uuid::Uuid::new_v4().to_string();
    let now = Instant::now();
    let mut turn = Turn {
        request,
        out: &handle.out,
        stop: handle.stop.subscribe(),
        live,
        turn: ClaudeTurn::new(prompt.clone(), request.session_id.clone(), live),
        session,
        clock: now,
        timers: TurnTimers::new(TurnTimersConfig {
            timeout_ms: 0.0,
            idle_ms: request.idle_timeout_ms,
            grace_ms: 0.0,
        }),
        drain_at: None,
        post_drain_at: None,
        usage_at: request.usage.then(|| now + USAGE_INTERVAL),
        usage: None,
        usage_captured: false,
        input_ended: false,
        settled: false,
        inventory_asked: false,
        failure: None,
        aborted: false,
        idle_timed_out: false,
        tasks_stopped: false,
        unwritten: false,
        ending: None,
        questions: Arc::default(),
    };
    let end = match turn.push_message(&request.content, Some(&prompt)) {
        Ok(_) => turn.follow(inbox).await,
        Err(message) => End::Thrown(message),
    };
    turn.finish(end).await
}

/// The CLI's context usage, or `None` (logged) when it can't say in time.
async fn context_usage(query: Arc<Query>, limit: Duration, out: Arc<Out>) -> Option<Json> {
    match tokio::time::timeout(limit, query.control("get_context_usage")).await {
        Ok(Ok(usage)) => Json::parse(&usage),
        Ok(Err(error)) => {
            out.log(
                "warn",
                "Claude getContextUsage failed; context-window meter unavailable for this turn",
                json!({ "event": "claude_context_usage_error", "error": error }),
            );
            None
        }
        Err(_) => {
            out.log(
                "warn",
                "Claude getContextUsage timed out; context-window meter unavailable for this turn",
                json!({ "event": "claude_context_usage_timeout", "timeoutMs": limit.as_millis() as u64 }),
            );
            None
        }
    }
}

/// End what a stopped CLI left running of its process tree.
async fn end_tree(tree: Snapshot, out: Arc<Out>) {
    if tree.members.is_empty() {
        return;
    }
    tokio::time::sleep(EXIT_GRACE).await;
    let root = tree.root_pid;
    let ended =
        tokio::task::spawn_blocking(move || terminate(&tree, DEFAULT_GRACE, &SystemHost)).await;
    let Ok(ended) = ended else { return };
    if !ended.signalled.is_empty() || !ended.survivors.is_empty() {
        out.log(
            "info",
            "Ended leftover processes of a stopped Claude turn",
            json!({
                "event": "claude_process_tree_ended",
                "rootPid": root,
                "signalled": ended.signalled.len(),
                "survivors": ended.survivors.len(),
            }),
        );
    }
}

impl Turn<'_> {
    fn elapsed(&self) -> f64 {
        self.clock.elapsed().as_secs_f64() * 1000.0
    }

    /// The session stays open after this turn, as things stand.
    fn stays_open(&self) -> bool {
        self.live && !self.session.retire.load(Ordering::Relaxed)
    }

    /// Write a user message; `prompt` is the turn's own, else it joins the
    /// running turn before the model's next step.
    fn push_message(&self, content: &Value, prompt: Option<&str>) -> Result<bool, String> {
        let mut message = json!({
            "type": "user",
            "message": { "role": "user", "content": content },
            "parent_tool_use_id": null,
        });
        match prompt {
            Some(uuid) => message["uuid"] = json!(uuid),
            None => message["priority"] = json!("next"),
        }
        self.session.query.input(&message.to_string())
    }

    /// `work`, unless the turn is stopped first.
    async fn or_stop<T>(&mut self, work: impl Future<Output = T>) -> Option<T> {
        tokio::select! {
            biased;
            _ = self.stop.wait_for(|stop| *stop) => None,
            done = work => Some(done),
        }
    }

    async fn next(&mut self, inbox: &mut mpsc::UnboundedReceiver<Command>) -> Step {
        let idle_at = self
            .timers
            .next_deadline()
            .map(|at| self.clock + Duration::from_secs_f64(at.max(0.0) / 1000.0));
        let deadline = [idle_at, self.drain_at, self.post_drain_at, self.usage_at]
            .into_iter()
            .flatten()
            .min()
            .unwrap_or_else(|| Instant::now() + NO_DEADLINE);
        let usage = async {
            match &mut self.usage {
                Some(usage) => usage.await.unwrap_or(None),
                None => std::future::pending().await,
            }
        };
        tokio::select! {
            biased;
            _ = self.stop.wait_for(|stop| *stop) => Step::Stop,
            Some(command) = inbox.recv() => Step::Command(command),
            line = self.session.lines.recv() => Step::Line(line),
            context = usage => Step::Usage(context),
            () = tokio::time::sleep_until(deadline) => Step::Timer,
        }
    }

    /// Read the CLI until the turn ends.
    async fn follow(&mut self, inbox: &mut mpsc::UnboundedReceiver<Command>) -> End {
        self.timers.start(self.elapsed());
        loop {
            let stepped = match self.next(inbox).await {
                Step::Stop => Err(ABORTED.to_owned()),
                Step::Command(command) => self.command(command).await,
                Step::Line(None) => return End::Finished,
                Step::Line(Some(line)) => match line["kind"].as_str() {
                    Some("closed") => {
                        return match line["exitError"].as_str() {
                            Some(error) => End::Thrown(error.to_owned()),
                            None => End::Finished,
                        }
                    }
                    _ => self.line(line).await,
                },
                Step::Usage(context) => {
                    self.usage = None;
                    self.usage_at = Some(Instant::now() + USAGE_INTERVAL);
                    if let Some(usage) = context.as_ref().and_then(context_snapshot) {
                        let usage: serde_json::Map<String, Value> =
                            usage.into_iter().map(|(key, value)| (key, json!(value))).collect();
                        self.out.emit(json!({ "kind": "usage", "usage": usage }));
                    }
                    Ok(())
                }
                Step::Timer => self.fire_timers().await,
            };
            if let Err(message) = stepped {
                if *self.stop.borrow() {
                    self.abort().await;
                }
                return End::Thrown(message);
            }
            if let Some(error) = self.failure.take() {
                return End::Failed(error);
            }
            if self.settled {
                return End::Finished;
            }
        }
    }

    async fn line(&mut self, line: Value) -> Result<(), String> {
        match line["kind"].as_str() {
            Some("initialized") => {
                let account = line["response"].get("account").cloned().unwrap_or_else(|| json!({}));
                self.out.emit(json!({ "kind": "account", "info": account }));
            }
            Some("request") => self.answer(&line),
            Some("cancel") => {
                let id = line["requestId"].as_str().unwrap_or_default();
                if let Some(ask) = lock(&self.questions).remove(id) {
                    self.out.cancel_ask(ask);
                }
            }
            Some("frame") => return self.frame(line["line"].as_str().unwrap_or_default()).await,
            _ => {}
        }
        Ok(())
    }

    async fn frame(&mut self, line: &str) -> Result<(), String> {
        // Every frame counts as activity, whatever its type.
        self.timers.activity(self.elapsed());
        self.post_drain_at = None;
        let first = self.turn.push(Json::parse(line).unwrap_or(Json::Null));
        self.act(first, line).await?;
        let second = self.turn.process();
        self.act(second, line).await
    }

    /// Run the turn's actions in order; `frame` is the one they came from.
    async fn act(&mut self, actions: Vec<ClaudeTurnAction>, frame: &str) -> Result<(), String> {
        for action in actions {
            match action {
                ClaudeTurnAction::Chunk(text) => {
                    self.write_chunk(&text).await?;
                    self.out.emit(json!({ "kind": "chunk", "text": text }));
                }
                ClaudeTurnAction::SessionId(id) => {
                    self.out.emit(json!({ "kind": "sessionId", "text": id }));
                }
                ClaudeTurnAction::Inventory(init) => self.inventory(init).await?,
                ClaudeTurnAction::Tool { event, args } => {
                    if let Some(reply) = &self.request.reply {
                        let stored = reply.tool(&event).await;
                        self.stored(stored)?;
                    }
                    self.out.emit(json!({ "kind": "tool", "json": event, "args": args }));
                }
                ClaudeTurnAction::BackgroundTasks(summary) => {
                    self.out.emit(json!({ "kind": "backgroundTasks", "json": summary }));
                }
                // Background work settles over frames that span turns: finish
                // this turn like any other and close the session after it.
                ClaudeTurnAction::RetireLive => self.session.retire.store(true, Ordering::Relaxed),
                ClaudeTurnAction::ArmDrainCap => {
                    if self.drain_at.is_none() && !self.request.drain_cap.is_zero() {
                        self.drain_at = Some(Instant::now() + self.request.drain_cap);
                    }
                }
                ClaudeTurnAction::ArmPostDrain => {
                    self.post_drain_at.get_or_insert_with(|| Instant::now() + POST_DRAIN_GRACE);
                }
                ClaudeTurnAction::Settle => self.settle().await?,
                ClaudeTurnAction::Fail(error) => {
                    self.out.emit(json!({ "kind": "resultFailed", "json": frame }));
                    self.failure = Some(error);
                }
                ClaudeTurnAction::Compaction(event) => {
                    self.out.emit(json!({ "kind": "compaction", "json": event }));
                }
                ClaudeTurnAction::RateLimit(info) => {
                    self.out.emit(json!({ "kind": "rateLimit", "json": info }));
                }
                ClaudeTurnAction::PermissionDenied(frame) => {
                    self.out.emit(json!({ "kind": "permissionDenied", "json": frame }));
                }
            }
        }
        Ok(())
    }

    /// Reply text into the chat's live turn, when it is written here.
    async fn write_chunk(&mut self, text: &str) -> Result<(), String> {
        match &self.request.reply {
            Some(reply) => {
                let stored = reply.chunk(text).await;
                self.stored(stored)
            }
            None => Ok(()),
        }
    }

    fn stored(&mut self, stored: Result<(), String>) -> Result<(), String> {
        self.unwritten |= stored.is_err();
        stored
    }

    /// Have Node store the tool inventory, before the turn goes on.
    async fn inventory(&mut self, init: Option<String>) -> Result<(), String> {
        if std::mem::replace(&mut self.inventory_asked, true) || !self.request.inventory {
            return Ok(());
        }
        let (_, answer) = self.out.ask("inventory", &json!({ "frame": init }));
        match self.or_stop(answer).await {
            None => Err(ABORTED.to_owned()),
            Some(Ok(Err(message))) => Err(message),
            Some(_) => Ok(()),
        }
    }

    /// The reply is complete: read the context usage while the CLI can still
    /// answer, then end its input, or leave a live session as it is.
    async fn settle(&mut self) -> Result<(), String> {
        self.drain_at = None;
        self.post_drain_at = None;
        if self.input_ended {
            return Ok(());
        }
        self.usage_at = None;
        self.usage = None;
        if !self.usage_captured && !self.request.text_only {
            self.usage_captured = true;
            let read = context_usage(
                Arc::clone(&self.session.query),
                self.request.context_usage_timeout,
                Arc::clone(self.out),
            );
            match self.or_stop(read).await {
                None => return Err(ABORTED.to_owned()),
                Some(Some(context)) => self.turn.add_context_usage(&context),
                Some(None) => {}
            }
        }
        if self.stays_open() {
            self.settled = true;
        } else {
            self.input_ended = true;
            self.session.query.end_input();
        }
        Ok(())
    }

    async fn command(&mut self, command: Command) -> Result<(), String> {
        match command {
            Command::Steer { content, answer } => {
                let steered = !self.input_ended
                    && self.turn.steer_allowed()
                    && self.push_message(&content, None).unwrap_or(false);
                let _ = answer.send(steered);
                if steered {
                    let reopened = self.turn.steer_pushed();
                    if !reopened.is_empty() {
                        self.post_drain_at = None;
                        return self.act(reopened, "").await;
                    }
                }
                Ok(())
            }
            Command::StopTasks { answer } => {
                let Some(actions) = self.turn.stop_background_tasks() else {
                    let _ = answer.send(false);
                    return Ok(());
                };
                self.tasks_stopped = true;
                self.end_processes().await;
                let stopped = self.act(actions, "").await;
                let _ = answer.send(stopped.is_ok());
                stopped
            }
        }
    }

    async fn fire_timers(&mut self) -> Result<(), String> {
        let now = Instant::now();
        let due = |at: Option<Instant>| at.is_some_and(|at| at <= now);
        if due(self.drain_at) {
            self.out.log(
                "warn",
                "Claude background-task drain exceeded the wall-clock cap; closing input and aborting",
                json!({
                    "event": "claude_background_drain_timeout",
                    "drainCapMs": self.request.drain_cap.as_millis() as u64,
                    "backgroundTaskCount": self.turn.background_task_count(),
                }),
            );
            self.abort().await;
            return Err(ABORTED.to_owned());
        }
        if !self.timers.take_due(self.elapsed()).is_empty() {
            // A tool call (ask_user may wait for the user) or background work
            // in flight means blocked, not idle.
            let (tools, tasks) = (self.turn.active_tool_count(), self.turn.background_task_count());
            let idle_ms = self.request.idle_timeout_ms;
            if self.timers.idle_fired(self.elapsed(), tools > 0 || tasks > 0) {
                self.out.log(
                    "error",
                    "Aborting Claude turn due to idle timeout",
                    json!({
                        "event": "claude_idle_timeout",
                        "elapsedMs": idle_ms,
                        "sessionId": self.turn.session_id(),
                    }),
                );
                self.idle_timed_out = true;
                self.abort().await;
                return Err(ABORTED.to_owned());
            }
            self.out.log(
                "debug",
                "Idle timeout suppressed — tool call(s)/background task(s) in flight; rescheduling",
                json!({
                    "event": "claude_idle_timeout_suppressed",
                    "elapsedMs": idle_ms,
                    "activeToolCount": tools,
                    "backgroundTaskCount": tasks,
                }),
            );
        }
        if due(self.usage_at) {
            self.usage_at = None;
            let (tx, rx) = oneshot::channel();
            self.usage = Some(rx);
            let query = Arc::clone(&self.session.query);
            let (limit, out) = (self.request.context_usage_timeout, Arc::clone(self.out));
            tokio::spawn(async move {
                let _ = tx.send(context_usage(query, limit, out).await);
            });
        }
        if due(self.post_drain_at) {
            self.post_drain_at = None;
            let actions = self.turn.post_drain_fired();
            return self.act(actions, "").await;
        }
        Ok(())
    }

    /// Answer a request from the CLI.
    fn answer(&self, line: &Value) {
        let query = &self.session.query;
        let id = line["requestId"].as_str().unwrap_or_default().to_owned();
        let request = &line["request"];
        match line["subtype"].as_str().unwrap_or_default() {
            "hook_callback" => {
                // `PostToolUse`: the main agent's `suggest_follow_ups` is the
                // last step. Going on, the model would write its answer twice.
                let input = &request["input"];
                let agent = !matches!(&input["agent_id"], Value::Null | Value::Bool(false))
                    && input["agent_id"] != "";
                let answer = if stops_after_tool(input["tool_name"].as_str(), agent) {
                    json!({ "continue": false, "stopReason": "Follow-up suggestions sent." })
                } else {
                    json!({})
                };
                let _ = query.respond(&id, Ok(&answer.to_string()));
            }
            "can_use_tool" if self.request.permissions => {
                let tool_use = request["tool_use_id"].clone();
                let (ask, answer) = self.out.ask(
                    "permission",
                    &json!({
                        "toolName": request["tool_name"],
                        "input": request.get("input").cloned().unwrap_or_else(|| json!({})),
                        "toolUseID": tool_use,
                    }),
                );
                lock(&self.questions).insert(id.clone(), ask);
                let (query, questions) = (Arc::clone(query), Arc::clone(&self.questions));
                tokio::spawn(async move {
                    let answer = answer.await.map_err(|_| AskError::Over);
                    lock(&questions).remove(&id);
                    let _ = match answer.and_then(|answer| answer.map_err(AskError::Failed)) {
                        Ok(mut decision) => {
                            if let Some(decision) = decision.as_object_mut() {
                                decision.insert("toolUseID".into(), tool_use);
                            }
                            query.respond(&id, Ok(&decision.to_string()))
                        }
                        Err(AskError::Failed(message)) => query.respond(&id, Err(&message)),
                        Err(AskError::Over) => Ok(()),
                    };
                });
            }
            "can_use_tool" => {
                let _ = query.respond(&id, Err("canUseTool callback is not provided."));
            }
            other => {
                let message = format!("Unsupported control request subtype: {other}");
                let _ = query.respond(&id, Err(&message));
            }
        }
    }

    /// Note the CLI's process tree while it runs; what is left of it ends
    /// after the CLI had time to stop its own children.
    async fn end_processes(&mut self) {
        if self.ending.is_some() {
            return;
        }
        let pid = self.session.query.pid();
        let capture = tokio::task::spawn_blocking(move || capture(pid, &SystemHost));
        let (tx, rx) = oneshot::channel();
        let (out, query) = (Arc::clone(self.out), Arc::clone(&self.session.query));
        self.ending = Some(tokio::spawn(async move {
            let tree = capture.await;
            let _ = tx.send(());
            if let Ok(tree) = tree {
                end_tree(tree, out).await;
            }
            query.stop_in_wsl().await;
        }));
        let _ = tokio::time::timeout(CAPTURE_TIMEOUT, rx).await;
    }

    /// Stop: kill the CLI and everything it started.
    async fn abort(&mut self) {
        self.aborted = true;
        self.end_processes().await;
        self.session.query.kill();
    }

    /// The turn's result; its session closes unless it stays open.
    async fn finish(mut self, end: End) -> (Done, Option<mpsc::UnboundedReceiver<Value>>) {
        let mut done = self.outcome(end).await;
        if done.result["success"] == true {
            // Node's Claude service ends a reply with an empty chunk.
            if let Err(message) = self.write_chunk("").await {
                done = Done::thrown(message, done.session_id, Vec::new());
            }
        } else if let Some(reply) = &self.request.reply {
            // coc's `settleStoppedTools`: a stopped turn leaves no call running.
            if *self.stop.borrow() {
                reply.settle_stopped();
            }
        }
        for action in self.turn.teardown() {
            if let ClaudeTurnAction::BackgroundTasks(summary) = action {
                self.out.emit(json!({ "kind": "backgroundTasks", "json": summary }));
            }
        }
        done.killed = self.aborted;
        let keep = self.settled && self.stays_open() && !self.aborted && !done.thrown;
        if !keep {
            if self.live {
                self.session.query.kill();
            } else {
                self.session.query.close().await;
            }
        }
        // Stop reports done only once the chat's processes are gone.
        if let Some(ending) = self.ending.take() {
            let _ = ending.await;
        }
        (done, keep.then_some(self.session.lines))
    }

    async fn outcome(&mut self, end: End) -> Done {
        let session_id = self.turn.session_id().to_owned();
        let end = match end {
            End::Finished if !self.aborted => {
                if self.session.reused
                    && !self.settled
                    && !self.turn.has_chunks()
                    && self.turn.started_tool_count() == 0
                {
                    let lost = Done::failed("Claude live session ended", session_id);
                    return Done { lost: true, ..lost };
                }
                match self.inventory(None).await {
                    Ok(()) => End::Finished,
                    Err(message) => End::Thrown(message),
                }
            }
            end => end,
        };
        match end {
            End::Failed(error) => Done::failed(error, session_id),
            End::Thrown(_) if self.tasks_stopped && !self.aborted && !self.unwritten => {
                self.completed(session_id)
            }
            End::Thrown(message) => {
                let message = if self.idle_timed_out {
                    let idle_ms = self.request.idle_timeout_ms;
                    format!("Request idle-timed out after {idle_ms}ms with no activity")
                } else {
                    message
                };
                Done::thrown(message, session_id, Vec::new())
            }
            End::Finished if !self.turn.accepted() && !self.tasks_stopped => {
                self.out.log(
                    "warn",
                    "Claude turn ended without taking the prompt",
                    json!({ "event": "claude_prompt_not_taken", "sessionId": session_id }),
                );
                Done { retry: true, ..Done::failed(PROMPT_NOT_DELIVERED_REASON, session_id) }
            }
            End::Finished => self.completed(session_id),
        }
    }

    fn completed(&self, session_id: String) -> Done {
        let result = json!({
            "success": true,
            "response": self.turn.response(),
            "sessionId": session_id,
            "tokenUsage": self.turn.token_usage().map(|usage| usage.stringify()),
            "userMessageEventId": self.turn.user_message_event_id(),
        });
        Done { result, session_id, ..Done::default() }
    }
}
