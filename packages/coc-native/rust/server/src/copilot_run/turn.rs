//! One `session.send` followed to its end (`streaming-session.ts`, and
//! `RequestRunner.sendWithTimeout` for a turn nobody streams).
//!
//! The CLI's events arrive on its reader thread, in order, and are handled
//! right there under the run's lock: an event sent before an answer is always
//! seen before it. Core's `CopilotTurn` says what each one means; this runs
//! its actions. The turn's own task only waits for the end and the timers.

use std::sync::Arc;
use std::time::Duration;

use coc_native_core::agent_turn::autopilot::{AutopilotEvent, AutopilotProgress};
use coc_native_core::agent_turn::timers::{TimerKind, TurnTimers, TurnTimersConfig};
use coc_native_core::copilot::request::is_model_unavailable_error;
use coc_native_core::copilot::tool_records::{ToolOutcome, ToolRecords};
use coc_native_core::copilot::turn::{CopilotTurn, CopilotTurnAction};
use coc_native_core::image_file::image_file_data_url;
use coc_native_core::ralph::json::Js;
use coc_native_core::transcripts::json::Json;
use coc_native_core::{agent_rules, transcripts::json::field_str};
use serde_json::{json, Value};
use tokio::sync::{oneshot, watch};

use super::{lock, now_ms, number, render, Run};

/// How long after `assistant.turn_end` a turn counts as over.
const TURN_END_GRACE_MS: f64 = 2000.0;
/// The least time between two context usage updates.
const USAGE_INTERVAL_MS: f64 = 3000.0;
/// How long the loop sleeps when no timer is armed.
const NO_DEADLINE: Duration = Duration::from_secs(3600);

/// What a run knows, behind one lock.
#[derive(Default)]
pub(super) struct State {
    pub(super) session_id: String,
    /// The CLI answered create or resume.
    pub(super) opened: bool,
    pub(super) detached: bool,
    pub(super) cancelled: bool,
    /// A cancel aborts the session itself.
    pub(super) stoppable: bool,
    /// The abort a cancel started; the session is detached after it.
    pub(super) abort: Option<tokio::task::JoinHandle<()>>,
    /// Report `mcp.oauth_required` to Node.
    pub(super) notify_oauth: bool,
    pub(super) next_ask: u64,
    pub(super) records: ToolRecords,
    turn: Option<Turn>,
}

/// A finished `session.send`.
pub(super) struct Ended {
    pub(super) response: String,
    pub(super) token_usage: Option<String>,
    pub(super) turn_count: u32,
    pub(super) user_message_event_id: Option<String>,
    pub(super) streamed: bool,
}

/// How a turn's events are read.
enum Reader {
    Streaming(Box<CopilotTurn>),
    /// Only the last message counts.
    Plain(String),
}

struct Turn {
    reader: Reader,
    timers: TurnTimers,
    started: f64,
    autopilot: Option<AutopilotProgress>,
    /// The latest context usage and when it goes out.
    usage: Option<(f64, String)>,
    last_todos: String,
    todo_snapshots: u32,
    /// Closes once the CLI has the prompt.
    prompted: watch::Receiver<()>,
    end: oneshot::Sender<Result<Ended, String>>,
}

pub(super) fn to_json(value: &Js) -> Json {
    Json::parse(&render(value)).unwrap_or(Json::Null)
}

fn to_js(value: Option<&Json>) -> Js {
    value.and_then(|value| Js::parse(&value.stringify())).unwrap_or(Js::Undef)
}

fn parse(json: Option<&String>) -> Option<Json> {
    json.and_then(|json| Json::parse(json))
}

fn autopilot_event(event: &Json) -> (AutopilotEvent, bool) {
    let data = event.get("data");
    let field = |key: &str| data.and_then(|data| data.get(key));
    let sub_agent = !matches!(field("parentToolCallId"), None | Some(Json::Null));
    let kind = match event.get("type").and_then(Json::as_str) {
        Some("user.message") => AutopilotEvent::UserMessage {
            continuation: matches!(field("isAutopilotContinuation"), Some(Json::Bool(true))),
        },
        Some("tool.execution_start") => AutopilotEvent::ToolStart,
        Some("assistant.message") => AutopilotEvent::AssistantMessage {
            tool_requests: field("toolRequests")
                .and_then(Json::as_array)
                .is_some_and(|requests| !requests.is_empty()),
        },
        _ => AutopilotEvent::Other,
    };
    (kind, sub_agent)
}

impl Run {
    /// Milliseconds on the timers' clock.
    fn elapsed(&self) -> f64 {
        self.clock.elapsed().as_secs_f64() * 1000.0
    }

    /// Send the prompt and wait for the turn to end.
    pub(super) async fn run_turn(self: &Arc<Self>) -> Result<Ended, String> {
        let streaming = self.streams();
        let timeout_ms = number(&self.request.prop("timeoutMs"));
        let (end, mut ended) = oneshot::channel();
        let (sending, prompted) = watch::channel(());
        {
            let mut state = lock(&self.state);
            if state.detached {
                return Err(format!("Copilot session {} is disconnected", state.session_id));
            }
            // A stop that came during set-up has aborted the session already:
            // a prompt sent now would start work nobody stops.
            if state.cancelled {
                return Err(super::ABORTED.into());
            }
            state.records.restart();
            let mut timers = TurnTimers::new(TurnTimersConfig {
                timeout_ms,
                idle_ms: if streaming { number(&self.request.prop("idleTimeoutMs")) } else { 0.0 },
                grace_ms: TURN_END_GRACE_MS,
            });
            timers.start(self.elapsed());
            state.turn = Some(Turn {
                reader: if streaming {
                    Reader::Streaming(Box::new(CopilotTurn::new(self.flag("wantsChunks"))))
                } else {
                    Reader::Plain(String::new())
                },
                timers,
                started: self.elapsed(),
                autopilot: (self.field("mode").as_deref() == Some("autopilot"))
                    .then(AutopilotProgress::new),
                usage: None,
                last_todos: String::new(),
                todo_snapshots: 0,
                prompted,
                end,
            });
        }
        let run = Arc::clone(self);
        self.tokio.spawn(async move {
            let _sending = sending;
            let mut message = vec![
                ("prompt", run.request.prop("prompt")),
                ("attachments", run.request.prop("attachments")),
            ];
            if streaming {
                message.push(("mode", run.request.prop("deliveryMode")));
            }
            if let Err(error) = run.call("session.send", message).await {
                run.fail_turn(&error);
            }
        });
        let ended = loop {
            let deadline = lock(&self.state).turn.as_ref().and_then(Turn::next_deadline);
            let wait = deadline.map_or(NO_DEADLINE, |at| {
                Duration::from_secs_f64((at - self.elapsed()).max(0.0) / 1000.0)
            });
            tokio::select! {
                biased;
                ended = &mut ended => break ended.unwrap_or_else(|_| Err(super::ABORTED.into())),
                () = self.timers_changed.notified() => {}
                () = tokio::time::sleep(wait) => self.timers_due(),
            }
        }?;
        // A stopped turn leaves no shells: Stop ends them.
        self.check_cancelled()?;
        if streaming && self.flag("wantsBackgroundTasks") {
            self.report_leftover_shells().await;
        }
        self.check_cancelled()?;
        Ok(ended)
    }

    /// Send a message into the running turn. `false`: no turn takes it any
    /// more, so the caller queues it.
    pub(crate) async fn steer(self: &Arc<Self>, message: &Js) -> bool {
        let prompted = lock(&self.state).turn.as_ref().map(|turn| turn.prompted.clone());
        let Some(mut prompted) = prompted else { return false };
        // Ahead of the prompt it would be a turn of its own, whose end is taken
        // for this one's.
        let _ = prompted.changed().await;
        let taken = match &mut lock(&self.state).turn {
            Some(Turn { reader: Reader::Streaming(turn), .. }) => turn.steer_started(),
            _ => false,
        };
        if !taken {
            return false;
        }
        let params = vec![
            ("prompt", message.prop("prompt")),
            ("attachments", message.prop("attachments")),
            ("mode", Js::str("immediate")),
            // A message that Copilot would show makes it move the running
            // command to the background and tell the model not to respond.
            ("displayPrompt", Js::str("")),
        ];
        if self.call("session.send", params).await.is_ok() {
            return true;
        }
        let mut state = lock(&self.state);
        if let Some(Turn { reader: Reader::Streaming(turn), .. }) = &mut state.turn {
            let actions = turn.steer_failed();
            self.apply(&mut state, actions);
        }
        false
    }

    // ── Events ──────────────────────────────────────────────────────────────

    /// One `session.event`, on the CLI's reader thread.
    pub(crate) fn on_event(self: &Arc<Self>, event: &Json) {
        let kind = event.get("type").and_then(Json::as_str).unwrap_or_default();
        let mut state = lock(&self.state);
        if state.detached {
            return;
        }
        if kind == "permission.requested" {
            let data = to_js(event.get("data"));
            if !data.prop("resolvedByHook").truthy() {
                self.on_permission(data);
            }
        } else if kind == "mcp.oauth_required" {
            drop(state);
            self.on_oauth_required(to_js(event.get("data")));
            return;
        }
        let Some(turn) = &mut state.turn else { return };
        if let Some(progress) = &mut turn.autopilot {
            let (event, sub_agent) = autopilot_event(event);
            if progress.observe(event, sub_agent).is_some() {
                self.stop_continuations();
            }
        }
        match &mut turn.reader {
            Reader::Streaming(turn) => {
                let actions = turn.push(event, now_ms());
                self.apply(&mut state, actions);
            }
            Reader::Plain(answer) => match kind {
                "assistant.message" => {
                    let content = field_str(event.get("data"), "content");
                    *answer = content.unwrap_or_default().to_owned();
                }
                "session.idle" => {
                    let ended = Ended {
                        response: std::mem::take(answer),
                        token_usage: None,
                        turn_count: 0,
                        user_message_event_id: None,
                        streamed: false,
                    };
                    finish(&mut state, Ok(ended));
                }
                "session.error" => {
                    let message = field_str(event.get("data"), "message");
                    let message = message.unwrap_or("Unknown session error").to_owned();
                    finish(&mut state, Err(message));
                }
                _ => {}
            },
        }
    }

    /// A nudged Autopilot turn did nothing: no more nudges in this request.
    fn stop_continuations(self: &Arc<Self>) {
        let run = Arc::clone(self);
        self.tokio.spawn(async move {
            lock(&run.shared.paused).insert(run.session_id());
            let _ = run.set_continuation(false).await;
        });
    }

    /// Fail the turn, if one is running.
    pub(super) fn fail_turn(self: &Arc<Self>, message: &str) {
        let mut state = lock(&self.state);
        match &mut state.turn {
            Some(Turn { reader: Reader::Streaming(turn), .. }) => {
                let actions = turn.fail(message);
                self.apply(&mut state, actions);
            }
            Some(_) => finish(&mut state, Err(message.to_owned())),
            None => {}
        }
    }

    /// Do what the turn decided, in order.
    fn apply(self: &Arc<Self>, state: &mut State, actions: Vec<CopilotTurnAction>) {
        for action in actions {
            let now = self.elapsed();
            let Some(turn) = &mut state.turn else { return };
            match action {
                CopilotTurnAction::Chunk(text) => {
                    if self.flag("wantsChunks") {
                        self.emit_chunk(&text);
                    }
                }
                CopilotTurnAction::Activity => turn.timers.activity(now),
                CopilotTurnAction::StartGrace => {
                    turn.timers.turn_end(now);
                    self.timers_changed.notify_one();
                }
                CopilotTurnAction::CancelGrace => turn.timers.turn_start(),
                CopilotTurnAction::ToolStart { id, name, parent_id, arguments } => {
                    let event = state.records.start(
                        id.as_deref(),
                        name.as_deref(),
                        parent_id.as_deref(),
                        parse(arguments.as_ref()).as_ref(),
                        now_ms(),
                    );
                    self.emit_tool(&event, None);
                }
                CopilotTurnAction::ToolComplete { id, success, result, error, parent_id } => {
                    let result = parse(result.as_ref());
                    let image = state.records.image_path(id.as_deref()).filter(|_| success);
                    let outcome = ToolOutcome {
                        success,
                        result: result.as_ref(),
                        error: error.as_deref(),
                        parent_id: parent_id.as_deref(),
                        image: image.and_then(image_file_data_url),
                    };
                    let event = state.records.complete(id.as_deref(), outcome, now_ms());
                    self.emit_tool(&event, result.as_ref().filter(|_| success));
                }
                CopilotTurnAction::ToolProgress { id, message } => {
                    if let Some(event) = state.records.progress(&id, message.as_deref()) {
                        self.emit_tool(&event, None);
                    }
                }
                CopilotTurnAction::Compaction(event) => {
                    self.emit(json!({ "kind": "compaction", "event": event }));
                }
                CopilotTurnAction::ContextUsage(usage) => {
                    if self.flag("wantsUsage") {
                        // The latest figures go out at most once per interval.
                        let at = turn.usage.take().map_or(now + USAGE_INTERVAL_MS, |(at, _)| at);
                        turn.usage = Some((at, usage));
                        self.timers_changed.notify_one();
                    }
                }
                CopilotTurnAction::BackgroundTasks => {
                    self.emit(json!({ "kind": "backgroundTasks" }));
                }
                CopilotTurnAction::ReadTodos => self.read_todos(),
                CopilotTurnAction::Settle(result) => {
                    self.log(
                        "info",
                        "Streaming completed",
                        json!({
                            "totalChars": result.response.encode_utf16().count(),
                            "turns": result.turn_count,
                            "elapsedMs": (now - turn.started).round(),
                        }),
                    );
                    let ended = Ended {
                        response: result.response,
                        token_usage: result.token_usage,
                        turn_count: result.turn_count,
                        user_message_event_id: result.user_message_event_id,
                        streamed: true,
                    };
                    finish(state, Ok(ended));
                }
                CopilotTurnAction::Fail(message) => {
                    // A lost default model is tried again on Auto.
                    let lost = is_model_unavailable_error(&message);
                    let level = if lost { "warn" } else { "error" };
                    self.log(level, "Session error", json!({ "errorMessage": message }));
                    finish(state, Err(message));
                }
            }
        }
    }

    /// A tool event; `result` is the raw result of a call that succeeded, for
    /// the tools Node wants to see results of.
    fn emit_tool(self: &Arc<Self>, event: &Json, result: Option<&Json>) {
        self.write(|live| live.tool(&Js::parse(&event.stringify()).unwrap_or(Js::Null)));
        let mut line = json!({ "kind": "tool", "event": event.stringify() });
        let intercepted = event.get("toolName").and_then(Json::as_str).is_some_and(|name| {
            matches!(self.request.prop("interceptTools"), Js::Arr(names)
                if names.contains(&Js::str(name)))
        });
        if let Some(result) = result.filter(|_| intercepted) {
            let content = result.as_str().or_else(|| field_str(Some(result), "content"));
            line["content"] = content.map_or(Value::Null, Value::from);
        }
        self.emit(line);
    }

    /// Copilot keeps the agent's todos in its session database and only says
    /// that they changed: report the whole list as an `update_todos` call.
    fn read_todos(self: &Arc<Self>) {
        let run = Arc::clone(self);
        self.tokio.spawn(async move {
            let _one_at_a_time = run.todos.lock().await;
            let Ok(answer) = run.call("session.plan.readSqlTodos", Vec::new()).await else {
                return;
            };
            let rows = Js::obj(vec![("rows", answer.prop("rows"))]);
            let Ok(todos) = agent_rules::run("copilot.todos", &rows) else { return };
            let snapshot = render(&todos);
            let mut state = lock(&run.state);
            let session_id = state.session_id.clone();
            let Some(turn) = state.turn.as_mut().filter(|turn| turn.last_todos != snapshot) else {
                return;
            };
            turn.last_todos = snapshot;
            turn.todo_snapshots += 1;
            let now = now_ms();
            let id = format!("{session_id}:todos:{}:{now}", turn.todo_snapshots);
            let arguments = to_json(&Js::obj(vec![("todos", todos)]));
            let started =
                state.records.start(Some(&id), Some("update_todos"), None, Some(&arguments), now);
            let empty = Json::Obj(vec![("content".into(), Json::Str(String::new()))]);
            let outcome = ToolOutcome { success: true, result: Some(&empty), ..Default::default() };
            let completed = state.records.complete(Some(&id), outcome, now);
            run.emit_tool(&started, None);
            run.emit_tool(&completed, None);
        });
    }

    // ── Timers ──────────────────────────────────────────────────────────────

    fn timers_due(self: &Arc<Self>) {
        let mut state = lock(&self.state);
        let now = self.elapsed();
        let Some(turn) = &mut state.turn else { return };
        if turn.usage.as_ref().is_some_and(|(at, _)| *at <= now) {
            if let Some((_, usage)) = turn.usage.take() {
                self.emit(json!({ "kind": "usage", "usage": usage }));
            }
        }
        for kind in turn.timers.take_due(now) {
            self.timer_fired(&mut state, kind, now);
        }
    }

    fn timer_fired(self: &Arc<Self>, state: &mut State, kind: TimerKind, now: f64) {
        let busy = state.records.active_count() > 0;
        let active = state.records.active_descriptions(now_ms());
        let Some(turn) = &mut state.turn else { return };
        let Reader::Streaming(machine) = &mut turn.reader else {
            if kind == TimerKind::Timeout {
                let ms = number(&self.request.prop("timeoutMs"));
                let message = format!("Timeout after {ms}ms waiting for session.idle");
                finish(state, Err(message));
            }
            return;
        };
        let (message, limit) = match kind {
            TimerKind::Grace => {
                let actions = machine.grace_fired();
                return self.apply(state, actions);
            }
            TimerKind::Timeout => {
                let ms = number(&self.request.prop("timeoutMs"));
                (format!("Request timed out after {ms}ms"), "timeout")
            }
            TimerKind::Idle => {
                // A running tool (ask_user waits for a person) or compaction
                // sends nothing for long: blocked is not idle.
                if !turn.timers.idle_fired(now, busy || machine.compaction_pending()) {
                    return;
                }
                let ms = number(&self.request.prop("idleTimeoutMs"));
                (format!("Request idle-timed out after {ms}ms with no activity"), "idle timeout")
            }
        };
        self.log(
            "error",
            &format!("Force-disconnecting session due to {limit}"),
            json!({ "activeTools": active }),
        );
        let run = Arc::clone(self);
        self.tokio.spawn(async move { drop(run.detach().await) });
        let actions = machine.fail(&message);
        self.apply(state, actions);
    }
}

impl Turn {
    fn next_deadline(&self) -> Option<f64> {
        let usage = self.usage.as_ref().map(|(at, _)| *at);
        [self.timers.next_deadline(), usage].into_iter().flatten().reduce(f64::min)
    }
}

/// The turn is over: nothing it still gets is reported any more.
fn finish(state: &mut State, ended: Result<Ended, String>) {
    if let Some(turn) = state.turn.take() {
        let _ = turn.end.send(ended);
    }
}
