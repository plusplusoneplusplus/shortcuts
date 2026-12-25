//! What one Copilot run's `session.event` stream means to CoC, sans IO.
//!
//! Ported from coc's agent `StreamingSession` event handling. A run is
//! one `session.send` (one CoC user turn, plus any steers sent into it). The
//! caller feeds every session event in wire order, tells the turn when its
//! own things happen (a steer was sent or failed, the turn-end grace timer
//! fired, the request failed), and runs the actions that come back: emit
//! text, arm or cancel the grace timer, report tool calls, compaction and
//! context usage, read the session's todos, and settle the run.
//!
//! How a run settles:
//! - `session.idle` settles it, unless a steer is still outstanding (its
//!   `user.message` has not arrived), which defers settling to that steer's
//!   own idle or to the grace timer.
//! - `assistant.turn_end` arms the grace timer; `assistant.turn_start`
//!   cancels it. When it fires with a reply in hand the run settles, unless a
//!   steer is outstanding or background tasks are still running.
//! - A settle while a provider-run compaction is in flight waits for it
//!   (disconnecting would cancel it), then settles when it completes.
//! - `session.error` fails the run. Copilot reports an empty last answer as
//!   one too ("No response was returned"): that is a silent turn when nobody
//!   waits for an answer ([`AnswerOwed`]), and a failure otherwise.
//! - `abort` settles with what arrived so far.
//!
//! The first settle or failure wins; anything after it is ignored.

use crate::agent_turn::text_blocks::{is_blank, separate_text_block};
use crate::codex::items::COC_LLM_TOOLS_MCP_SERVER_NAME;
use crate::forge_utils::final_reply::EPILOGUE_TOOLS;
use crate::transcripts::json::Json;

/// The error a pending compaction fails with when the run ends first.
pub const COMPACTION_INTERRUPTED: &str = "Session ended before context compaction completed";

/// The run's lifecycle: `Streaming` until the first settle or failure.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum TurnState {
    Streaming,
    Settled,
    Cancelled,
}

impl TurnState {
    pub fn as_str(self) -> &'static str {
        match self {
            TurnState::Streaming => "Streaming",
            TurnState::Settled => "Settled",
            TurnState::Cancelled => "Cancelled",
        }
    }
}

/// What a settled run returns.
#[derive(Clone, Debug, PartialEq)]
pub struct CopilotTurnResult {
    /// The non-blank messages joined by a blank line, else the streamed text.
    pub response: String,
    /// The `TokenUsage` object as JSON, when any `assistant.usage` arrived.
    pub token_usage: Option<String>,
    /// `assistant.turn_end` events seen.
    pub turn_count: u32,
    /// Id of the run's first `user.message` event: the rewind anchor.
    pub user_message_event_id: Option<String>,
}

/// One thing the caller does, in order.
#[derive(Clone, Debug, PartialEq)]
pub enum CopilotTurnAction {
    /// Stream this reply text.
    Chunk(String),
    /// Provider activity: restart the idle window.
    Activity,
    /// Arm the turn-end grace timer.
    StartGrace,
    /// Cancel the turn-end grace timer.
    CancelGrace,
    /// `tool.execution_start`. `name` is already bare for CoC's own tools.
    /// `arguments` is the JSON text of `data.arguments`.
    ToolStart {
        id: Option<String>,
        name: Option<String>,
        parent_id: Option<String>,
        arguments: Option<String>,
    },
    /// `tool.execution_complete`. `result` is the JSON text of `data.result`;
    /// `error` is `data.error.message`.
    ToolComplete {
        id: Option<String>,
        success: bool,
        result: Option<String>,
        error: Option<String>,
        parent_id: Option<String>,
    },
    /// `tool.execution_progress`.
    ToolProgress { id: String, message: Option<String> },
    /// A provider-run compaction event (`ProviderCompactionEvent` JSON).
    Compaction(String),
    /// The context-window snapshot (`MidTurnTokenUsage` JSON) after a
    /// `session.usage_info` or a completed compaction.
    ContextUsage(String),
    /// Background work started; settling now waits for `session.idle`.
    BackgroundTasks,
    /// The agent's todos changed: read and report them.
    ReadTodos,
    /// The run settled with this result.
    Settle(CopilotTurnResult),
    /// The run failed with this message.
    Fail(String),
}

/// Token counts summed over the run's `assistant.usage` events, plus the
/// latest context-window figures.
#[derive(Default)]
struct Usage {
    input: f64,
    output: f64,
    cache_read: f64,
    cache_write: f64,
    cost: Option<f64>,
    duration: Option<f64>,
    requests: u32,
    token_limit: Option<f64>,
    current: Option<f64>,
    system: Option<f64>,
    tool_definitions: Option<f64>,
    conversation: Option<f64>,
}

impl Usage {
    fn record(&mut self, data: Option<&Json>) {
        self.requests += 1;
        self.input += num(data, "inputTokens").unwrap_or(0.0);
        self.output += num(data, "outputTokens").unwrap_or(0.0);
        self.cache_read += num(data, "cacheReadTokens").unwrap_or(0.0);
        self.cache_write += num(data, "cacheWriteTokens").unwrap_or(0.0);
        if let Some(cost) = num(data, "cost") {
            self.cost = Some(self.cost.unwrap_or(0.0) + cost);
        }
        if let Some(duration) = num(data, "duration") {
            self.duration = Some(self.duration.unwrap_or(0.0) + duration);
        }
    }

    fn record_info(&mut self, info: &ContextInfo) {
        let set = |slot: &mut Option<f64>, value: Option<f64>| {
            if value.is_some() {
                *slot = value;
            }
        };
        set(&mut self.token_limit, info.token_limit);
        set(&mut self.current, info.current);
        set(&mut self.system, info.system);
        set(&mut self.tool_definitions, info.tool_definitions);
        set(&mut self.conversation, info.conversation);
    }

    fn breakdown(&self, out: &mut Vec<(String, Json)>) {
        push_num(out, "systemTokens", self.system);
        push_num(out, "toolDefinitionsTokens", self.tool_definitions);
        push_num(out, "conversationTokens", self.conversation);
    }

    /// `MidTurnTokenUsage`: the context-window fields alone.
    fn context_snapshot(&self) -> String {
        let mut out = Vec::new();
        push_num(&mut out, "tokenLimit", self.token_limit);
        push_num(&mut out, "currentTokens", self.current);
        self.breakdown(&mut out);
        Json::Obj(out).stringify()
    }

    /// `TokenUsage`, once any request reported usage.
    fn token_usage(&self) -> Option<String> {
        if self.requests == 0 {
            return None;
        }
        let mut out = Vec::new();
        push_num(&mut out, "inputTokens", Some(self.input));
        push_num(&mut out, "outputTokens", Some(self.output));
        push_num(&mut out, "cacheReadTokens", Some(self.cache_read));
        push_num(&mut out, "cacheWriteTokens", Some(self.cache_write));
        push_num(&mut out, "totalTokens", Some(self.input + self.output));
        push_num(&mut out, "cost", self.cost);
        push_num(&mut out, "duration", self.duration);
        push_num(&mut out, "turnCount", Some(f64::from(self.requests)));
        push_num(&mut out, "tokenLimit", self.token_limit);
        push_num(&mut out, "currentTokens", self.current);
        self.breakdown(&mut out);
        Some(Json::Obj(out).stringify())
    }
}

/// The context-window fields of a `session.usage_info` or a completed
/// compaction.
struct ContextInfo {
    token_limit: Option<f64>,
    current: Option<f64>,
    system: Option<f64>,
    tool_definitions: Option<f64>,
    conversation: Option<f64>,
}

impl ContextInfo {
    fn of(data: Option<&Json>, current_key: &str) -> Self {
        Self {
            token_limit: num(data, "tokenLimit"),
            current: num(data, current_key),
            system: num(data, "systemTokens"),
            tool_definitions: num(data, "toolDefinitionsTokens"),
            conversation: num(data, "conversationTokens"),
        }
    }
}

/// Recovers an answer the model left only in its thinking before calling
/// `suggest_follow_ups`. Every tool boundary clears the candidate and the
/// visible-text state.
#[derive(Default)]
struct AnswerFallback {
    text_since_tool: bool,
    last_thinking: String,
    pending: Option<String>,
}

impl AnswerFallback {
    fn on_text(&mut self) {
        self.text_since_tool = true;
        self.pending = None;
    }

    fn on_thinking(&mut self, thinking: &str) {
        if !is_blank(thinking) {
            self.last_thinking = thinking.to_owned();
        }
    }

    /// Whether this tool call recovered an answer.
    fn on_tool_use(&mut self, name: &str) -> bool {
        let recovered = if !self.text_since_tool && name == "suggest_follow_ups" {
            Some(js_trim(&self.last_thinking).to_owned()).filter(|t| !t.is_empty())
        } else {
            None
        };
        let found = recovered.is_some();
        self.pending = recovered;
        self.text_since_tool = false;
        self.last_thinking.clear();
        found
    }
}

/// How the texts CoC sends for threads' results begin; they ask for no reply
/// when a result adds nothing new.
const THREAD_RESULT_TAG: &str = "<coc-thread-result>";

/// Tools whose call is an answer in itself: they show the user something, or
/// put off or hand on the work, and may be the last thing a turn does.
const ANSWERING_TOOLS: [&str; 20] = [
    "add_diff_comment",
    "add_project_repo",
    "ask_user",
    "create_pull_request",
    "cron",
    "move_thread",
    "propose_linked_pull_requests",
    "react",
    "reply_artifact_comment",
    "reply_page_comment",
    "request_decision",
    "resolve_comment",
    "scheduleWakeup",
    "send_message",
    "send_to_conversation",
    "set_thread_reminder",
    "set_thread_resolved",
    "task_complete",
    "update_project_instructions",
    "write_artifact",
];

/// Whether an empty last answer leaves somebody without one.
struct AnswerOwed {
    /// A message asks for an answer: any but a thread's result.
    asked: bool,
    /// Text, or an answering tool, came after the last such message, and no
    /// other work after that.
    answered: bool,
}

impl AnswerOwed {
    fn on_message(&mut self, text: &str, first: bool) {
        let asks = !text.contains(THREAD_RESULT_TAG);
        if first {
            self.asked = asks;
        } else if asks {
            self.asked = true;
            self.answered = false;
        }
    }

    fn on_text(&mut self) {
        self.answered = true;
    }

    fn on_tool_use(&mut self, name: &str) {
        if ANSWERING_TOOLS.contains(&name) {
            self.answered = true;
        } else if !EPILOGUE_TOOLS.contains(&name) {
            self.answered = false;
        }
    }

    fn is_owed(&self) -> bool {
        self.asked && !self.answered
    }
}

/// A provider-run compaction still in flight.
struct PendingCompaction {
    id: String,
    trigger: Option<String>,
    tokens_before: Option<f64>,
}

/// One Copilot run.
pub struct CopilotTurn {
    state: TurnState,
    /// Whether the caller streams text (`onStreamingChunk` is set).
    streams: bool,
    response: String,
    messages: Vec<String>,
    turn_count: u32,
    usage: Usage,
    fallback: AnswerFallback,
    waiting_for_background_tasks: bool,
    /// The main agent's latest `assistant.message` had no text and no tool
    /// calls.
    last_answer_empty: bool,
    answer: AnswerOwed,
    user_message_event_id: Option<String>,
    last_chunk: Option<String>,
    message_ended: bool,
    pending_compaction: Option<PendingCompaction>,
    /// A settle arrived while a compaction ran; it settles when that ends.
    compaction_deferred: bool,
    steers_accepted: u32,
    user_messages_seen: u32,
    /// `session.idle` arrived while a steer was outstanding.
    idle_deferred: bool,
}

impl CopilotTurn {
    /// A run that has just sent its prompt. `streams`: the caller streams
    /// reply text, so a message that arrives without deltas is streamed whole.
    pub fn new(streams: bool) -> Self {
        Self {
            state: TurnState::Streaming,
            streams,
            response: String::new(),
            messages: Vec::new(),
            turn_count: 0,
            usage: Usage::default(),
            fallback: AnswerFallback::default(),
            waiting_for_background_tasks: false,
            last_answer_empty: false,
            answer: AnswerOwed { asked: true, answered: false },
            user_message_event_id: None,
            last_chunk: None,
            message_ended: false,
            pending_compaction: None,
            compaction_deferred: false,
            steers_accepted: 0,
            user_messages_seen: 0,
            idle_deferred: false,
        }
    }

    pub fn state(&self) -> TurnState {
        self.state
    }

    pub fn is_streaming(&self) -> bool {
        self.state == TurnState::Streaming
    }

    /// A provider-run compaction is in flight (the idle timer stays quiet).
    pub fn compaction_pending(&self) -> bool {
        self.pending_compaction.is_some()
    }

    /// Background tasks started and `session.idle` has not arrived since.
    pub fn waiting_for_background_tasks(&self) -> bool {
        self.waiting_for_background_tasks
    }

    /// `assistant.turn_end` events seen so far.
    pub fn turn_count(&self) -> u32 {
        self.turn_count
    }

    /// The caller is about to send a steer into this run. False once the run
    /// stopped streaming: queue the message instead.
    pub fn steer_started(&mut self) -> bool {
        if !self.is_streaming() {
            return false;
        }
        self.steers_accepted += 1;
        true
    }

    /// The steer's send failed.
    pub fn steer_failed(&mut self) -> Vec<CopilotTurnAction> {
        let mut actions = Vec::new();
        self.steers_accepted = self.steers_accepted.saturating_sub(1);
        if (self.idle_deferred || self.compaction_deferred) && !self.steer_pending() {
            self.settle_with_result(&mut actions);
        }
        actions
    }

    /// The turn-end grace timer fired.
    pub fn grace_fired(&mut self) -> Vec<CopilotTurnAction> {
        let mut actions = Vec::new();
        if self.idle_deferred {
            // The steered message never arrived after idle.
            self.settle_with_result(&mut actions);
        } else if self.steer_pending() || self.waiting_for_background_tasks {
            // Skip: a steer or background work keeps the run open.
        } else if self.is_streaming()
            && (!self.messages.is_empty()
                || !self.response.is_empty()
                || self.fallback.pending.is_some())
        {
            self.settle_with_result(&mut actions);
        }
        actions
    }

    /// The run failed outside the event stream (send error, timeout): a
    /// pending compaction fails with the same message.
    pub fn fail(&mut self, message: &str) -> Vec<CopilotTurnAction> {
        let mut actions = Vec::new();
        self.fail_into(message.to_owned(), &mut actions);
        actions
    }

    /// Translate one session event (`{ type, data?, id?, agentId? }`). `now`
    /// is the time in ms, used only to name a compaction that has no id.
    pub fn push(&mut self, event: &Json, now: f64) -> Vec<CopilotTurnAction> {
        let mut actions = Vec::new();
        let data = event.get("data");
        match event.get("type").and_then(Json::as_str) {
            Some("user.message") => self.on_user_message(event, &mut actions),
            Some("assistant.message_delta") => self.on_delta(event, &mut actions),
            Some("assistant.message") => self.on_message(event, &mut actions),
            Some("assistant.turn_start") => {
                self.compaction_deferred = false;
                actions.push(CopilotTurnAction::CancelGrace);
            }
            Some("assistant.turn_end") => {
                self.turn_count += 1;
                if self.is_streaming() {
                    actions.push(CopilotTurnAction::StartGrace);
                }
            }
            Some("session.idle") => {
                self.waiting_for_background_tasks = false;
                if self.steer_pending() {
                    self.idle_deferred = true;
                    actions.push(CopilotTurnAction::StartGrace);
                } else {
                    self.settle_with_result(&mut actions);
                }
            }
            Some("session.error") => self.on_error(data, &mut actions),
            Some("assistant.usage") => self.usage.record(data),
            Some("session.usage_info") => {
                self.on_context_info(&ContextInfo::of(data, "currentTokens"), &mut actions)
            }
            Some("tool.execution_start") => {
                actions.push(CopilotTurnAction::Activity);
                let name = str_field(data, "toolName").filter(|n| !n.is_empty()).map(|name| {
                    bare_tool_name(
                        name,
                        str_field(data, "mcpServerName"),
                        str_field(data, "mcpToolName"),
                    )
                });
                actions.push(CopilotTurnAction::ToolStart {
                    id: owned(str_field(data, "toolCallId")),
                    name,
                    parent_id: owned(str_field(data, "parentToolCallId")),
                    arguments: data.and_then(|d| d.get("arguments")).map(Json::stringify),
                });
            }
            Some("tool.execution_complete") => {
                actions.push(CopilotTurnAction::Activity);
                actions.push(CopilotTurnAction::ToolComplete {
                    id: owned(str_field(data, "toolCallId")),
                    success: matches!(data.and_then(|d| d.get("success")), Some(Json::Bool(true))),
                    result: data.and_then(|d| d.get("result")).map(Json::stringify),
                    error: owned(str_field(data.and_then(|d| d.get("error")), "message")),
                    parent_id: owned(str_field(data, "parentToolCallId")),
                });
            }
            Some("tool.execution_progress") => actions.push(CopilotTurnAction::ToolProgress {
                id: str_field(data, "toolCallId")
                    .filter(|id| !id.is_empty())
                    .unwrap_or("(unknown)")
                    .to_owned(),
                message: owned(str_field(data, "progressMessage")),
            }),
            Some("session.compaction_start") => self.on_compaction_start(event, now, &mut actions),
            Some("session.compaction_complete") => {
                self.on_compaction_complete(event, now, &mut actions)
            }
            Some("session.background_tasks_changed") => {
                self.compaction_deferred = false;
                if !self.waiting_for_background_tasks {
                    self.waiting_for_background_tasks = true;
                    actions.push(CopilotTurnAction::CancelGrace);
                    actions.push(CopilotTurnAction::BackgroundTasks);
                }
            }
            Some("session.todos_changed") => actions.push(CopilotTurnAction::ReadTodos),
            Some("abort") => {
                self.fail_pending_compaction(COMPACTION_INTERRUPTED, &mut actions);
                self.settle_with_result(&mut actions);
            }
            _ => {}
        }
        actions
    }

    /// An accepted steer has not shown up as a `user.message` yet (the first
    /// `user.message` is the run's own prompt).
    fn steer_pending(&self) -> bool {
        self.steers_accepted > self.user_messages_seen.saturating_sub(1)
    }

    fn chunk(&mut self, text: String, actions: &mut Vec<CopilotTurnAction>) {
        self.last_chunk = Some(text.clone());
        actions.push(CopilotTurnAction::Chunk(text));
    }

    /// Keep the first `user.message` id as the rewind anchor: steers add
    /// more `user.message` events, and truncating at the earliest drops the
    /// whole turn.
    fn on_user_message(&mut self, event: &Json, actions: &mut Vec<CopilotTurnAction>) {
        self.compaction_deferred = false;
        self.user_messages_seen += 1;
        // What the model was told; a steered message shows no `content`.
        let data = event.get("data");
        let text = str_field(data, "transformedContent").or_else(|| str_field(data, "content"));
        // Copilot's own, such as Autopilot's nudges, ask for nothing.
        let nudge = data.and_then(|d| d.get("isAutopilotContinuation"));
        if str_field(data, "source").is_none() && !matches!(nudge, Some(Json::Bool(true))) {
            self.answer.on_message(text.unwrap_or(""), self.user_messages_seen == 1);
        }
        if self.idle_deferred && !self.steer_pending() {
            // The steered message is running now; its own idle settles.
            self.idle_deferred = false;
            actions.push(CopilotTurnAction::CancelGrace);
        }
        if self.user_message_event_id.is_none() {
            self.user_message_event_id = event
                .get("id")
                .and_then(Json::as_str)
                .filter(|id| !id.is_empty())
                .map(str::to_owned);
        }
    }

    fn on_delta(&mut self, event: &Json, actions: &mut Vec<CopilotTurnAction>) {
        let data = event.get("data");
        let mut delta = str_field(data, "deltaContent").unwrap_or("").to_owned();
        if delta.is_empty() {
            return;
        }
        if self.message_ended {
            delta = separate_text_block(self.last_chunk.as_deref(), &delta);
        }
        self.response.push_str(&delta);
        self.message_ended = false;
        actions.push(CopilotTurnAction::Activity);
        if is_main_agent(event) && !is_blank(&delta) {
            self.fallback.on_text();
        }
        self.chunk(delta, actions);
    }

    fn on_message(&mut self, event: &Json, actions: &mut Vec<CopilotTurnAction>) {
        let data = event.get("data");
        let content = str_field(data, "content").unwrap_or("").to_owned();
        if !content.is_empty() {
            self.messages.push(content.clone());
            self.message_ended = true;
        }
        if is_main_agent(event) {
            let requests = data.and_then(|d| d.get("toolRequests")).and_then(Json::as_array);
            self.last_answer_empty = is_blank(&content) && requests.is_none_or(<[Json]>::is_empty);
            if !is_blank(&content) {
                self.fallback.on_text();
                self.answer.on_text();
            }
            if let Some(thinking) = str_field(data, "reasoningText").filter(|t| !t.is_empty()) {
                self.fallback.on_thinking(thinking);
            }
            for request in requests.unwrap_or_default() {
                let name = bare_tool_name(
                    str_field(Some(request), "name").unwrap_or(""),
                    str_field(Some(request), "mcpServerName"),
                    str_field(Some(request), "mcpToolName"),
                );
                self.answer.on_tool_use(&name);
                if self.fallback.on_tool_use(&name) {
                    actions.push(CopilotTurnAction::Activity);
                }
            }
        }
        // No deltas arrived, but the caller streams: send the message whole.
        if self.streams && !content.is_empty() && self.response.is_empty() {
            actions.push(CopilotTurnAction::Activity);
            let chunk = separate_text_block(self.last_chunk.as_deref(), &content);
            self.chunk(chunk, actions);
        }
    }

    fn on_error(&mut self, data: Option<&Json>, actions: &mut Vec<CopilotTurnAction>) {
        if self.last_answer_empty && !self.answer.is_owed() && is_empty_answer_error(data) {
            self.settle_with_result(actions);
            return;
        }
        let message = str_field(data, "message").filter(|m| !m.is_empty());
        let message = message.unwrap_or("Unknown session error");
        self.fail_into(format!("Copilot session error: {message}"), actions);
    }

    fn on_context_info(&mut self, info: &ContextInfo, actions: &mut Vec<CopilotTurnAction>) {
        self.usage.record_info(info);
        actions.push(CopilotTurnAction::ContextUsage(self.usage.context_snapshot()));
    }

    /// Infinite-session compaction Copilot runs on its own. Sub-agent and
    /// manual ones (CoC's `/compact` reports through its own call) are not
    /// forwarded.
    fn on_compaction_start(
        &mut self,
        event: &Json,
        now: f64,
        actions: &mut Vec<CopilotTurnAction>,
    ) {
        let data = event.get("data");
        let trigger = str_field(data, "trigger");
        if is_sub_agent(event) || trigger == Some("manual") {
            return;
        }
        actions.push(CopilotTurnAction::Activity);
        let id = str_field(data, "compactionAttemptId")
            .or_else(|| event.get("id").and_then(Json::as_str))
            .map(str::to_owned)
            .unwrap_or_else(|| fallback_compaction_id(now));
        let pending = PendingCompaction {
            id,
            trigger: trigger.map(str::to_owned),
            tokens_before: num(data, "currentTokens"),
        };
        actions.push(CopilotTurnAction::Compaction(compaction_event(
            &pending.id,
            "started",
            pending.trigger.as_deref(),
            pending.tokens_before,
            None,
            None,
        )));
        self.pending_compaction = Some(pending);
    }

    fn on_compaction_complete(
        &mut self,
        event: &Json,
        now: f64,
        actions: &mut Vec<CopilotTurnAction>,
    ) {
        let data = event.get("data");
        let trigger = str_field(data, "trigger");
        if is_sub_agent(event) || trigger == Some("manual") {
            return;
        }
        actions.push(CopilotTurnAction::Activity);
        let id = str_field(data, "compactionAttemptId")
            .map(str::to_owned)
            .or_else(|| self.pending_compaction.as_ref().map(|p| p.id.clone()))
            .or_else(|| event.get("id").and_then(Json::as_str).map(str::to_owned))
            .unwrap_or_else(|| fallback_compaction_id(now));
        if self.pending_compaction.as_ref().is_some_and(|p| p.id == id) {
            self.pending_compaction = None;
        }
        let success = matches!(data.and_then(|d| d.get("success")), Some(Json::Bool(true)));
        let after = num(data, "postCompactionTokens");
        if success && after.is_some() {
            self.on_context_info(&ContextInfo::of(data, "postCompactionTokens"), actions);
        }
        let error = str_field(data, "error")
            .or_else(|| str_field(data, "outcomeReason"))
            .or_else(|| str_field(data, "outcome"))
            .filter(|e| !e.is_empty());
        actions.push(CopilotTurnAction::Compaction(compaction_event(
            &id,
            if success { "completed" } else { "failed" },
            trigger,
            num(data, "preCompactionTokens"),
            after.filter(|_| success),
            error.filter(|_| !success),
        )));
        if self.pending_compaction.is_none()
            && self.compaction_deferred
            && !self.steer_pending()
            && !self.waiting_for_background_tasks
        {
            self.compaction_deferred = false;
            self.settle_with_result(actions);
        }
    }

    fn fail_pending_compaction(&mut self, error: &str, actions: &mut Vec<CopilotTurnAction>) {
        if let Some(pending) = self.pending_compaction.take() {
            actions.push(CopilotTurnAction::Compaction(compaction_event(
                &pending.id,
                "failed",
                pending.trigger.as_deref(),
                pending.tokens_before,
                None,
                Some(error),
            )));
        }
    }

    fn fail_into(&mut self, message: String, actions: &mut Vec<CopilotTurnAction>) {
        if !self.is_streaming() {
            return;
        }
        self.state = TurnState::Cancelled;
        self.fail_pending_compaction(&message, actions);
        actions.push(CopilotTurnAction::Fail(message));
    }

    fn settle_with_result(&mut self, actions: &mut Vec<CopilotTurnAction>) {
        if !self.is_streaming() {
            return;
        }
        if self.pending_compaction.is_some() {
            // Disconnecting now would cancel the compaction: drain it first.
            self.compaction_deferred = true;
            actions.push(CopilotTurnAction::CancelGrace);
            return;
        }
        if let Some(recovered) = self.fallback.pending.take() {
            self.messages.push(recovered.clone());
            self.chunk(recovered, actions);
        }
        let joined: Vec<&str> =
            self.messages.iter().map(String::as_str).filter(|m| !is_blank(m)).collect();
        let response = if joined.is_empty() { self.response.clone() } else { joined.join("\n\n") };
        self.state = TurnState::Settled;
        actions.push(CopilotTurnAction::Settle(CopilotTurnResult {
            response,
            token_usage: self.usage.token_usage(),
            turn_count: self.turn_count,
            user_message_event_id: self.user_message_event_id.clone(),
        }));
    }
}

/// CoC's own tools lose their MCP server prefix; anything else keeps its name.
pub fn bare_tool_name(name: &str, server: Option<&str>, tool: Option<&str>) -> String {
    match tool.filter(|t| !t.is_empty()) {
        Some(tool) if server == Some(COC_LLM_TOOLS_MCP_SERVER_NAME) => tool.to_owned(),
        _ => name.to_owned(),
    }
}

/// Copilot's error for a turn whose final answer came back empty.
fn is_empty_answer_error(data: Option<&Json>) -> bool {
    if str_field(data, "errorType") != Some("query") {
        return false;
    }
    let message = str_field(data, "message").unwrap_or("");
    message.strip_prefix("No response was returned").is_some_and(|rest| {
        // `\b`: the next character, if any, is not a word character.
        !rest.starts_with(|c: char| c.is_ascii_alphanumeric() || c == '_')
    })
}

/// `{ id, phase, trigger, execution?, tokensBefore?, tokensAfter?, error? }`.
fn compaction_event(
    id: &str,
    phase: &str,
    trigger: Option<&str>,
    tokens_before: Option<f64>,
    tokens_after: Option<f64>,
    error: Option<&str>,
) -> String {
    let (trigger, execution) = match trigger {
        Some("threshold") => ("threshold", Some("background")),
        Some("context_limit_retry") => ("overflow", Some("blocking")),
        _ => ("other", None),
    };
    let mut out = vec![
        ("id".to_owned(), Json::Str(id.to_owned())),
        ("phase".to_owned(), Json::Str(phase.to_owned())),
        ("trigger".to_owned(), Json::Str(trigger.to_owned())),
    ];
    if let Some(execution) = execution {
        out.push(("execution".to_owned(), Json::Str(execution.to_owned())));
    }
    push_num(&mut out, "tokensBefore", tokens_before);
    push_num(&mut out, "tokensAfter", tokens_after);
    if let Some(error) = error {
        out.push(("error".to_owned(), Json::Str(error.to_owned())));
    }
    Json::Obj(out).stringify()
}

fn fallback_compaction_id(now: f64) -> String {
    let mut id = String::from("copilot-compaction-");
    crate::transcripts::json::write_js_number(&mut id, now);
    id
}

/// Main-agent event: no `agentId` and no `data.parentToolCallId`.
fn is_main_agent(event: &Json) -> bool {
    !is_sub_agent(event)
        && str_field(event.get("data"), "parentToolCallId").is_none_or(str::is_empty)
}

fn is_sub_agent(event: &Json) -> bool {
    event.get("agentId").and_then(Json::as_str).is_some_and(|id| !id.is_empty())
}

fn str_field<'a>(value: Option<&'a Json>, key: &str) -> Option<&'a str> {
    value?.get(key)?.as_str()
}

fn num(value: Option<&Json>, key: &str) -> Option<f64> {
    match value?.get(key)? {
        Json::Num(n) => Some(*n),
        _ => None,
    }
}

fn owned(value: Option<&str>) -> Option<String> {
    value.filter(|v| !v.is_empty()).map(str::to_owned)
}

fn push_num(out: &mut Vec<(String, Json)>, key: &str, value: Option<f64>) {
    if let Some(value) = value {
        out.push((key.to_owned(), Json::Num(value)));
    }
}

fn js_trim(text: &str) -> &str {
    text.trim_matches(crate::forge_utils::is_js_whitespace)
}

#[cfg(test)]
mod tests;
