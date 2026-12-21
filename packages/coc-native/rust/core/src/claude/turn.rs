//! What one Claude Code turn's stream-json frames mean to CoC, sans IO.
//!
//! Ported from coc-agent-sdk's `ClaudeSDKService.sendTurn` frame loop. The
//! caller feeds every CLI frame in wire order (in two steps, so it can stop
//! between them when the turn is aborted), tells the turn when its own things
//! happen (a steer was pushed, the post-drain quiet window ended, the user
//! stopped the background tasks), and runs the actions that come back: emit
//! reply text, report tool calls, background tasks and compaction, capture the
//! tool inventory, arm the drain timers, and settle or fail the turn.
//!
//! How a turn settles:
//! - A successful `result` settles it at once when no background task is
//!   tracked. Otherwise the result is a terminal signal held until the tasks
//!   drain, and the caller arms the drain cap.
//! - A final assistant message (`stop_reason: "end_turn"`) settles it as soon
//!   as no background task is left. A drained `result` settles after the
//!   post-drain quiet window instead (the CLI may re-invoke after a task
//!   reports).
//! - `session_state_changed` to `idle` settles it regardless of tracking.
//! - A failed `result` fails it.
//! - A live turn (a pinned chat's session that stays open) settles only on
//!   its `result`; registering a background task retires the live session
//!   and the turn finishes the classic way.
//!
//! The caller keeps the timers, the CLI process and its control requests,
//! the tool-call records with their timestamps, and logging.

use std::collections::HashSet;

use crate::agent_turn::text_blocks::separate_text_block;
use crate::tool_result::serialize_with_images;
use crate::transcripts::json::Json;

const COC_TOOL_PREFIX: &str = "mcp__coc_llm_tools__";
const TERMINAL_TASK_STATUSES: [&str; 3] = ["completed", "failed", "killed"];

/// What the caller does, in order.
#[derive(Clone, Debug, PartialEq)]
pub enum ClaudeTurnAction {
    /// Reply text to stream (already in the turn's response).
    Chunk(String),
    /// The CLI named the session: publish this id.
    SessionId(String),
    /// Capture the tool inventory, from this `init` frame (JSON) or, with
    /// none, as unavailable. Sent once per turn.
    Inventory(Option<String>),
    /// A tool event (`ToolEvent` JSON) and the call's arguments as recorded.
    Tool { event: String, args: String },
    /// The background task summary changed (JSON for `onBackgroundTasksChanged`).
    BackgroundTasks(String),
    /// A background task started on a live session: close it after this turn.
    RetireLive,
    /// A `result` is waiting on background tasks: start the wall-clock cap.
    ArmDrainCap,
    /// Tasks drained after a `result`: start the post-drain quiet window.
    ArmPostDrain,
    /// Settle: read the context usage, then end the input (or, on a live
    /// session, stop reading frames).
    Settle,
    /// The CLI reported a failed `result`; the turn fails with this error.
    Fail(String),
    /// A provider compaction event (JSON).
    Compaction(String),
    /// The session's latest rate-limit info (JSON).
    RateLimit(String),
    /// The CLI auto-denied a tool call (the frame as JSON), for the log.
    PermissionDenied(String),
}

/// The CLI's acknowledgement of the prompt CoC sent (`command_lifecycle`
/// frames or `user_message_uuid(s)` stamps), or, from a CLI that stamps
/// nothing, the first reply content.
#[derive(Debug)]
struct PromptDelivery {
    uuid: String,
    taken: bool,
    stamping: bool,
}

impl PromptDelivery {
    fn on_frame(&mut self, frame: &Json) {
        if self.taken || !frame.is_object() {
            return;
        }
        if frame.get("type").and_then(Json::as_str) == Some("command_lifecycle") {
            self.stamping = true;
            let state = frame.get("state").map(js_string).unwrap_or_default();
            if frame.get("command_uuid").and_then(Json::as_str) == Some(self.uuid.as_str())
                && (state == "started" || state == "completed")
            {
                self.taken = true;
            }
            return;
        }
        let single = frame.get("user_message_uuid");
        let list = frame.get("user_message_uuids").and_then(Json::as_array);
        if single.and_then(Json::as_str).is_some() || list.is_some() {
            self.stamping = true;
            let named = single.and_then(Json::as_str) == Some(self.uuid.as_str())
                || list.is_some_and(|l| l.iter().any(|v| v.as_str() == Some(self.uuid.as_str())));
            if named {
                self.taken = true;
            }
            return;
        }
        if !self.stamping && is_reply_content(frame) {
            self.taken = true;
        }
    }
}

fn is_reply_content(frame: &Json) -> bool {
    if is_truthy(frame.get("parent_tool_use_id")) {
        return false;
    }
    match frame.get("type").and_then(Json::as_str) {
        Some("assistant") => {
            let message = frame.get("message");
            if message.and_then(|m| m.get("model")).and_then(Json::as_str) == Some("<synthetic>") {
                return false;
            }
            message
                .and_then(|m| m.get("content"))
                .and_then(Json::as_array)
                .is_some_and(|c| !c.is_empty())
        }
        Some("stream_event") => matches!(
            frame.get("event").and_then(|e| e.get("type")).and_then(Json::as_str),
            Some("content_block_start" | "content_block_delta")
        ),
        Some("result") => frame.get("result").and_then(Json::as_str).is_some_and(|r| !r.is_empty()),
        _ => false,
    }
}

/// Recovers a final answer the model wrote only as thinking before calling
/// `suggest_follow_ups`.
#[derive(Debug, Default)]
struct AnswerFallback {
    text_since_tool: bool,
    last_thinking: String,
}

impl AnswerFallback {
    fn on_text(&mut self) {
        self.text_since_tool = true;
    }

    fn on_thinking(&mut self, thinking: &str) {
        if !thinking.trim().is_empty() {
            self.last_thinking = thinking.to_owned();
        }
    }

    fn on_tool_use(&mut self, name: &str) -> Option<String> {
        let recovered = (!self.text_since_tool && name == "suggest_follow_ups")
            .then(|| self.last_thinking.trim().to_owned())
            .filter(|t| !t.is_empty());
        self.text_since_tool = false;
        self.last_thinking.clear();
        recovered
    }
}

/// Main-agent text deltas (`stream_event` frames), and how much of each
/// message's streamed text the finished message repeats.
#[derive(Debug, Default)]
struct PartialText {
    current_message: Option<String>,
    started_blocks: HashSet<i64>,
    /// Message id -> (streamed text, bytes already matched by finished text).
    streamed: Vec<(String, String, usize)>,
}

enum Finished {
    NotStreamed,
    Streamed(String),
}

impl PartialText {
    fn on_stream_event(&mut self, event: Option<&Json>, previous: Option<&str>) -> Option<String> {
        let event = event.filter(|e| e.is_object())?;
        match event.get("type").and_then(Json::as_str) {
            Some("message_start") => {
                self.current_message = event
                    .get("message")
                    .and_then(|m| m.get("id"))
                    .and_then(Json::as_str)
                    .map(str::to_owned);
                self.started_blocks.clear();
                None
            }
            Some("content_block_delta") => {
                let delta = event.get("delta")?;
                if delta.get("type").and_then(Json::as_str) != Some("text_delta") {
                    return None;
                }
                let text = delta.get("text").and_then(Json::as_str).filter(|t| !t.is_empty())?;
                let id = self.current_message.clone().filter(|id| !id.is_empty())?;
                match self.streamed.iter_mut().find(|(m, _, _)| *m == id) {
                    Some((_, raw, _)) => raw.push_str(text),
                    None => self.streamed.push((id, text.to_owned(), 0)),
                }
                let index = match event.get("index") {
                    Some(Json::Num(n)) => *n as i64,
                    _ => -1,
                };
                if !self.started_blocks.insert(index) {
                    return Some(text.to_owned());
                }
                Some(separate_text_block(previous, text))
            }
            _ => None,
        }
    }

    fn consume_finished_text(&mut self, message_id: Option<&str>, text: &str) -> Finished {
        let Some(entry) = message_id
            .filter(|id| !id.is_empty())
            .and_then(|id| self.streamed.iter_mut().find(|(m, _, _)| m == id))
        else {
            return Finished::NotStreamed;
        };
        let (_, raw, consumed) = entry;
        let remaining = &raw[*consumed..];
        if remaining.starts_with(text) {
            *consumed += text.len();
            return Finished::Streamed(String::new());
        }
        if !remaining.is_empty() && text.starts_with(remaining) {
            let rest = text[remaining.len()..].to_owned();
            *consumed = raw.len();
            return Finished::Streamed(rest);
        }
        Finished::NotStreamed
    }
}

/// Provider compaction events from `status` and `compact_boundary` frames.
#[derive(Debug, Default)]
struct Compaction {
    sequence: u32,
    /// The current attempt: id and whether it settled.
    current: Option<(String, bool)>,
}

impl Compaction {
    fn open(&mut self) -> String {
        if !matches!(self.current, Some((_, false))) {
            self.sequence += 1;
            self.current = Some((format!("claude-compaction-{}", self.sequence), false));
        }
        self.current.as_ref().map(|(id, _)| id.clone()).unwrap_or_default()
    }

    fn settle(&mut self) {
        if let Some((_, settled)) = self.current.as_mut() {
            *settled = true;
        }
    }

    fn on_status(&mut self, frame: &Json) -> Option<Json> {
        if frame.get("status").and_then(Json::as_str) == Some("compacting") {
            if matches!(self.current, Some((_, false))) {
                return None;
            }
            let id = self.open();
            return Some(obj(vec![
                ("id", Json::Str(id)),
                ("phase", s("started")),
                ("trigger", s("threshold")),
            ]));
        }
        let result = frame.get("compact_result").filter(|r| is_truthy(Some(r)))?;
        let success = result.as_str() == Some("success");
        if success && matches!(self.current, Some((_, true))) {
            return None;
        }
        let id = self.open();
        self.settle();
        if success {
            return Some(obj(vec![
                ("id", Json::Str(id)),
                ("phase", s("completed")),
                ("trigger", s("threshold")),
            ]));
        }
        let mut event =
            vec![("id", Json::Str(id)), ("phase", s("failed")), ("trigger", s("threshold"))];
        if let Some(error) = frame.get("compact_error").filter(|e| is_truthy(Some(e))) {
            event.push(("error", error.clone()));
        }
        Some(obj(event))
    }

    fn on_boundary(&mut self, frame: &Json) -> Option<Json> {
        let meta = frame.get("compact_metadata");
        if meta.and_then(|m| m.get("trigger")).and_then(Json::as_str) == Some("manual") {
            return None;
        }
        let id = self.open();
        self.settle();
        let mut event =
            vec![("id", Json::Str(id)), ("phase", s("completed")), ("trigger", s("threshold"))];
        if let Some(Json::Num(n)) = meta.and_then(|m| m.get("pre_tokens")) {
            event.push(("tokensBefore", Json::Num(*n)));
        }
        if let Some(Json::Num(n)) = meta.and_then(|m| m.get("post_tokens")) {
            event.push(("tokensAfter", Json::Num(*n)));
        }
        Some(obj(event))
    }
}

#[derive(Clone, Debug, PartialEq)]
struct BackgroundTask {
    id: String,
    agent: bool,
    tool_use_id: Option<String>,
    kind_type: Option<String>,
    description: Option<String>,
}

#[derive(Clone, Debug)]
struct ToolRecord {
    id: String,
    name: String,
    parent: Option<String>,
    args: Json,
}

/// Token usage summed over the turn's `result` frames, plus the context
/// snapshot read at the end. Keys keep `TokenUsage`'s order.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct ClaudeUsage {
    input: f64,
    output: f64,
    cache_read: f64,
    cache_write: f64,
    turns: f64,
    cost: Option<f64>,
    duration: Option<f64>,
    snapshot: Vec<(String, f64)>,
}

impl ClaudeUsage {
    /// `addClaudeUsage`: `None` when the frame has no `usage`.
    fn add(current: Option<ClaudeUsage>, frame: &Json) -> Option<ClaudeUsage> {
        let Some(usage) = frame.get("usage").filter(|u| is_truthy(Some(u))) else {
            return current;
        };
        let mut sum = current.unwrap_or_default();
        let cache_read = number(usage.get("cache_read_input_tokens"));
        let cache_write = number(usage.get("cache_creation_input_tokens"));
        sum.input += number(usage.get("input_tokens")) + cache_read + cache_write;
        sum.output += number(usage.get("output_tokens"));
        sum.cache_read += cache_read;
        sum.cache_write += cache_write;
        sum.turns += number(frame.get("num_turns")).max(1.0);
        if let Some(Json::Num(cost)) = frame.get("total_cost_usd").filter(|v| finite(v)) {
            sum.cost = Some(sum.cost.unwrap_or(0.0) + cost);
        }
        if let Some(Json::Num(ms)) = frame.get("duration_ms").filter(|v| finite(v)) {
            sum.duration = Some(sum.duration.unwrap_or(0.0) + ms);
        }
        Some(sum)
    }

    pub fn to_json(&self) -> Json {
        let mut fields = vec![
            ("inputTokens", Json::Num(self.input)),
            ("outputTokens", Json::Num(self.output)),
            ("cacheReadTokens", Json::Num(self.cache_read)),
            ("cacheWriteTokens", Json::Num(self.cache_write)),
            ("totalTokens", Json::Num(self.input + self.output)),
            ("turnCount", Json::Num(self.turns)),
        ];
        if let Some(cost) = self.cost {
            fields.push(("actualUsdCost", Json::Num(cost)));
        }
        if let Some(duration) = self.duration {
            fields.push(("duration", Json::Num(duration)));
        }
        let mut out: Vec<(String, Json)> =
            fields.into_iter().map(|(k, v)| (k.to_owned(), v)).collect();
        for (key, value) in &self.snapshot {
            match out.iter_mut().find(|(k, _)| k == key) {
                Some((_, slot)) => *slot = Json::Num(*value),
                None => out.push((key.clone(), Json::Num(*value))),
            }
        }
        Json::Obj(out)
    }
}

/// `extractClaudeContextSnapshot`: the context fields of a
/// `getContextUsage()` reply, or `None` when it carries none.
pub fn context_snapshot(context: &Json) -> Option<Vec<(String, f64)>> {
    if !context.is_object() {
        return None;
    }
    let positive = |key: &str| Some(number(context.get(key))).filter(|n| *n > 0.0);
    let sum_entries = |key: &str| -> Option<f64> {
        let entries = context.get(key)?.as_array()?;
        let mut total = 0.0;
        let mut seen = false;
        for entry in entries {
            if let Some(Json::Num(n)) = entry.get("tokens").filter(|v| finite(v)) {
                total += n;
                seen = true;
            }
        }
        seen.then_some(total)
    };
    let sum_optional = |values: &[Option<f64>]| -> Option<f64> {
        let present: Vec<f64> = values.iter().flatten().copied().collect();
        (!present.is_empty()).then(|| present.iter().sum())
    };
    let breakdown = context.get("messageBreakdown").filter(|b| is_truthy(Some(b))).and_then(|b| {
        let field = |key: &str| match b.get(key) {
            Some(Json::Num(n)) if n.is_finite() => Some(*n),
            _ => None,
        };
        sum_optional(&[
            field("toolCallTokens"),
            field("toolResultTokens"),
            field("attachmentTokens"),
            field("assistantMessageTokens"),
            field("userMessageTokens"),
            field("redirectedContextTokens"),
            field("unattributedTokens"),
        ])
    });
    let mut snapshot = Vec::new();
    let mut put = |key: &str, value: Option<f64>| {
        if let Some(value) = value {
            snapshot.push((key.to_owned(), value));
        }
    };
    put("tokenLimit", positive("maxTokens"));
    put("currentTokens", positive("totalTokens"));
    put("systemTokens", sum_entries("systemPromptSections"));
    put(
        "toolDefinitionsTokens",
        sum_optional(&[
            sum_entries("systemTools"),
            sum_entries("mcpTools"),
            sum_entries("deferredBuiltinTools"),
        ]),
    );
    put("conversationTokens", breakdown);
    (!snapshot.is_empty()).then_some(snapshot)
}

/// One Claude turn's decisions.
#[derive(Debug)]
pub struct ClaudeTurn {
    chunks: Vec<String>,
    delivery: PromptDelivery,
    fallback: AnswerFallback,
    partial: PartialText,
    compaction: Compaction,
    usage: Option<ClaudeUsage>,
    anchor: Option<String>,
    session_id: String,
    inventory_captured: bool,
    tools: Vec<ToolRecord>,
    started: HashSet<String>,
    active: HashSet<String>,
    background: Vec<BackgroundTask>,
    agent_idle: bool,
    terminal_seen: bool,
    terminal_assistant: bool,
    settling: bool,
    failed: bool,
    live: bool,
    pending: Option<Json>,
}

impl ClaudeTurn {
    /// `prompt_uuid`: the uuid CoC sent with the prompt. `session_id`: the
    /// id the turn started on. `live`: the turn runs on a live session that
    /// stays open after it.
    pub fn new(prompt_uuid: String, session_id: String, live: bool) -> Self {
        Self {
            chunks: Vec::new(),
            delivery: PromptDelivery { uuid: prompt_uuid, taken: false, stamping: false },
            fallback: AnswerFallback::default(),
            partial: PartialText::default(),
            compaction: Compaction::default(),
            usage: None,
            anchor: None,
            session_id,
            inventory_captured: false,
            tools: Vec::new(),
            started: HashSet::new(),
            active: HashSet::new(),
            background: Vec::new(),
            agent_idle: false,
            terminal_seen: false,
            terminal_assistant: false,
            settling: false,
            failed: false,
            live,
            pending: None,
        }
    }

    /// The reply so far.
    pub fn response(&self) -> String {
        self.chunks.concat()
    }

    pub fn has_chunks(&self) -> bool {
        !self.chunks.is_empty()
    }

    /// Tool calls started this turn.
    pub fn started_tool_count(&self) -> usize {
        self.started.len()
    }

    /// Tool calls started and not yet answered (idle-timeout suppression).
    pub fn active_tool_count(&self) -> usize {
        self.active.len()
    }

    pub fn background_task_count(&self) -> usize {
        self.background.len()
    }

    /// The CLI took the prompt.
    pub fn accepted(&self) -> bool {
        self.delivery.taken
    }

    /// The transcript uuid of the prompt: the turn's rewind anchor.
    pub fn user_message_event_id(&self) -> Option<&str> {
        self.anchor.as_deref()
    }

    /// The session id the turn runs on now.
    pub fn session_id(&self) -> &str {
        &self.session_id
    }

    pub fn token_usage(&self) -> Option<Json> {
        self.usage.as_ref().map(ClaudeUsage::to_json)
    }

    /// `addClaudeContextUsage`: fold a `getContextUsage()` reply into the
    /// turn's usage.
    pub fn add_context_usage(&mut self, context: &Json) {
        if !context.is_object() {
            return;
        }
        if self.usage.is_none() {
            if let Some(api) = context.get("apiUsage").filter(|u| is_truthy(Some(u))) {
                let frame = obj(vec![("usage", api.clone()), ("num_turns", Json::Num(1.0))]);
                self.usage = ClaudeUsage::add(None, &frame);
            }
        }
        let snapshot = context_snapshot(context);
        if self.usage.is_none() && snapshot.is_some() {
            self.usage = Some(ClaudeUsage::default());
        }
        if let (Some(usage), Some(snapshot)) = (self.usage.as_mut(), snapshot) {
            for (key, value) in snapshot {
                match usage.snapshot.iter_mut().find(|(k, _)| *k == key) {
                    Some((_, slot)) => *slot = value,
                    None => usage.snapshot.push((key, value)),
                }
            }
        }
    }

    /// First half of a frame: prompt delivery, the session id and the tool
    /// inventory. The caller may stop here (the turn was aborted); otherwise
    /// it runs these actions and calls [`ClaudeTurn::process`].
    pub fn push(&mut self, frame: Json) -> Vec<ClaudeTurnAction> {
        let mut actions = Vec::new();
        self.delivery.on_frame(&frame);
        if self.anchor.is_none() && self.delivery.taken && self.delivery.stamping {
            self.anchor = Some(self.delivery.uuid.clone());
        }
        if let Some(id) =
            frame.get("session_id").and_then(Json::as_str).filter(|id| !id.trim().is_empty())
        {
            if id != self.session_id {
                self.session_id = id.to_owned();
                actions.push(ClaudeTurnAction::SessionId(id.to_owned()));
            }
        }
        if !self.inventory_captured {
            if is_system(&frame, "init") {
                self.inventory_captured = true;
                actions.push(ClaudeTurnAction::Inventory(Some(frame.stringify())));
            } else if is_assistant(&frame) || frame_type(&frame) == Some("result") {
                self.inventory_captured = true;
                actions.push(ClaudeTurnAction::Inventory(None));
            }
        }
        self.pending = Some(frame);
        actions
    }

    /// Second half of the frame passed to [`ClaudeTurn::push`].
    pub fn process(&mut self) -> Vec<ClaudeTurnAction> {
        let Some(frame) = self.pending.take() else { return Vec::new() };
        let mut actions = Vec::new();
        if self.failed {
            return actions;
        }
        let main_agent = !is_truthy(frame.get("parent_tool_use_id"));
        match frame_type(&frame) {
            Some("stream_event") => {
                if main_agent {
                    let last = self.chunks.last().map(String::as_str);
                    if let Some(text) = self.partial.on_stream_event(frame.get("event"), last) {
                        if !text.trim().is_empty() {
                            self.fallback.on_text();
                        }
                        self.append(&mut actions, text, false);
                    }
                }
            }
            Some("assistant") if is_assistant(&frame) => {
                self.on_assistant(&frame, main_agent, &mut actions)
            }
            Some("user") => {
                self.capture_anchor(&frame);
                self.on_tool_results(&frame, &mut actions);
            }
            Some("result") => self.on_result(&frame, &mut actions),
            Some("rate_limit_event") => {
                if let Some(info) = frame.get("rate_limit_info").filter(|i| i.is_object()) {
                    actions.push(ClaudeTurnAction::RateLimit(info.stringify()));
                }
            }
            Some("system") => self.on_system(&frame, &mut actions),
            _ => {}
        }
        actions
    }

    /// May a steer join this turn now? After a terminal signal only pending
    /// background work keeps the turn open; a steer then reopens it.
    pub fn steer_allowed(&self) -> bool {
        !self.settling && !self.failed && !(self.terminal_seen && self.background.is_empty())
    }

    /// The caller pushed a steer into the turn's input.
    pub fn steer_pushed(&mut self) -> Vec<ClaudeTurnAction> {
        let mut actions = Vec::new();
        if self.terminal_seen {
            self.terminal_seen = false;
            self.terminal_assistant = false;
            self.agent_idle = false;
            actions.push(self.background_summary());
        }
        actions
    }

    /// The post-drain quiet window ended.
    pub fn post_drain_fired(&mut self) -> Vec<ClaudeTurnAction> {
        if !self.background.is_empty() || self.settling {
            return Vec::new();
        }
        self.settle()
    }

    /// The user stopped the background tasks of a finished reply. `None`
    /// when there is nothing to stop; else the turn settles.
    pub fn stop_background_tasks(&mut self) -> Option<Vec<ClaudeTurnAction>> {
        if self.settling || !self.agent_idle || self.background.is_empty() {
            return None;
        }
        self.background.clear();
        let mut actions = vec![self.background_summary()];
        actions.extend(self.settle());
        Some(actions)
    }

    /// The turn is over: no background task is its own any more.
    pub fn teardown(&mut self) -> Vec<ClaudeTurnAction> {
        if self.background.is_empty() {
            return Vec::new();
        }
        self.background.clear();
        self.agent_idle = false;
        vec![self.background_summary()]
    }

    fn live_turn(&self) -> bool {
        self.live
    }

    fn append(&mut self, actions: &mut Vec<ClaudeTurnAction>, text: String, new_block: bool) {
        let chunk = if new_block {
            separate_text_block(self.chunks.last().map(String::as_str), &text)
        } else {
            text
        };
        self.chunks.push(chunk.clone());
        actions.push(ClaudeTurnAction::Chunk(chunk));
    }

    fn on_assistant(
        &mut self,
        frame: &Json,
        main_agent: bool,
        actions: &mut Vec<ClaudeTurnAction>,
    ) {
        let message = frame.get("message");
        let message_id =
            message.and_then(|m| m.get("id")).and_then(Json::as_str).map(str::to_owned);
        let parent = frame
            .get("parent_tool_use_id")
            .and_then(Json::as_str)
            .filter(|p| !p.is_empty())
            .map(str::to_owned);
        let blocks =
            message.and_then(|m| m.get("content")).and_then(Json::as_array).unwrap_or(&[]).to_vec();
        let mut first_text = true;
        for block in &blocks {
            let kind = block.get("type").and_then(Json::as_str);
            if kind == Some("text") {
                let Some(text) = block.get("text").and_then(Json::as_str) else { continue };
                if main_agent {
                    if let Finished::Streamed(rest) =
                        self.partial.consume_finished_text(message_id.as_deref(), text)
                    {
                        first_text = false;
                        if !rest.is_empty() {
                            self.append(actions, rest, false);
                        }
                        self.fallback.on_text();
                        continue;
                    }
                }
                let new_block = first_text;
                first_text = false;
                self.append(actions, text.to_owned(), new_block);
                if main_agent {
                    self.fallback.on_text();
                }
            } else if kind == Some("thinking") && main_agent {
                if let Some(thinking) = block.get("thinking").and_then(Json::as_str) {
                    self.fallback.on_thinking(thinking);
                }
            } else if kind == Some("tool_use") {
                let (Some(id), Some(name)) = (
                    block.get("id").and_then(Json::as_str),
                    block.get("name").and_then(Json::as_str),
                ) else {
                    continue;
                };
                let tool_name = normalize_tool_name(name);
                if main_agent {
                    if let Some(recovered) = self.fallback.on_tool_use(&tool_name) {
                        self.append(actions, recovered, true);
                    }
                }
                self.on_tool_use(id, &tool_name, block.get("input"), parent.clone(), actions);
                let background = block.get("input").and_then(|i| i.get("run_in_background"))
                    == Some(&Json::Bool(true));
                if background {
                    let agent = tool_name == "task";
                    self.register_background(
                        Some(id),
                        agent,
                        Some(&tool_name),
                        None,
                        Some(id),
                        actions,
                    );
                }
            }
        }
        let stop_reason = message.and_then(|m| m.get("stop_reason")).and_then(Json::as_str);
        if stop_reason == Some("end_turn") {
            self.terminal_assistant = true;
            self.terminal_seen = true;
            self.settle_if_ready(actions);
            if !self.settling && !self.live_turn() {
                self.mark_agent_idle(actions);
            }
        }
    }

    fn on_tool_use(
        &mut self,
        id: &str,
        name: &str,
        input: Option<&Json>,
        parent: Option<String>,
        actions: &mut Vec<ClaudeTurnAction>,
    ) {
        if !self.started.insert(id.to_owned()) {
            return;
        }
        self.active.insert(id.to_owned());
        let args = normalize_tool_input(name, input);
        let mut event = vec![
            ("type", s("tool-start")),
            ("toolCallId", s(id)),
            ("toolName", s(name)),
            ("parameters", args.clone()),
        ];
        if let Some(parent) = &parent {
            event.push(("parentToolCallId", s(parent)));
        }
        self.tools.push(ToolRecord {
            id: id.to_owned(),
            name: name.to_owned(),
            parent,
            args: args.clone(),
        });
        actions
            .push(ClaudeTurnAction::Tool { event: obj(event).stringify(), args: args.stringify() });
    }

    fn capture_anchor(&mut self, frame: &Json) {
        if self.anchor.is_some() {
            return;
        }
        let Some(uuid) = frame.get("uuid").and_then(Json::as_str).filter(|u| !u.is_empty()) else {
            return;
        };
        if is_truthy(frame.get("isReplay"))
            || is_truthy(frame.get("isSynthetic"))
            || is_truthy(frame.get("parent_tool_use_id"))
        {
            return;
        }
        let content = frame.get("message").and_then(|m| m.get("content"));
        let has_tool_result = content.and_then(Json::as_array).is_some_and(|blocks| {
            blocks.iter().any(|b| b.get("type").and_then(Json::as_str) == Some("tool_result"))
        });
        if has_tool_result {
            return;
        }
        self.anchor = Some(uuid.to_owned());
    }

    fn on_tool_results(&mut self, frame: &Json, actions: &mut Vec<ClaudeTurnAction>) {
        let mut handled = HashSet::new();
        let blocks = frame
            .get("message")
            .and_then(|m| m.get("content"))
            .and_then(Json::as_array)
            .unwrap_or(&[])
            .to_vec();
        for block in &blocks {
            if block.get("type").and_then(Json::as_str) != Some("tool_result") {
                continue;
            }
            let Some(id) = block.get("tool_use_id").and_then(Json::as_str) else { continue };
            handled.insert(id.to_owned());
            self.active.remove(id);
            let is_error = is_truthy(block.get("is_error"));
            self.on_tool_result(id, block.get("content"), is_error, actions);
        }
        let fallback =
            frame.get("parent_tool_use_id").and_then(Json::as_str).filter(|p| !p.is_empty());
        if let (Some(id), Some(result)) = (fallback, frame.get("tool_use_result")) {
            if !handled.contains(id) {
                let id = id.to_owned();
                self.active.remove(&id);
                self.on_tool_result(&id, Some(result), false, actions);
            }
        }
    }

    fn on_tool_result(
        &mut self,
        id: &str,
        content: Option<&Json>,
        is_error: bool,
        actions: &mut Vec<ClaudeTurnAction>,
    ) {
        let existing = self.tools.iter().position(|t| t.id == id);
        let name =
            existing.map_or_else(|| "unknown_tool".to_owned(), |i| self.tools[i].name.clone());
        let parent = existing.and_then(|i| self.tools[i].parent.clone());
        let result = stringify_tool_result(content);
        let metadata = tool_result_metadata(&name, content, &result);
        let args = match existing {
            Some(index) => {
                if let Some(Json::Obj(extra)) = metadata {
                    merge_into(&mut self.tools[index].args, extra);
                }
                self.tools[index].args.clone()
            }
            None => {
                let args = metadata.unwrap_or_else(|| Json::Obj(Vec::new()));
                self.tools.push(ToolRecord {
                    id: id.to_owned(),
                    name: name.clone(),
                    parent: None,
                    args: args.clone(),
                });
                args
            }
        };
        let mut event = vec![
            ("type", s(if is_error { "tool-failed" } else { "tool-complete" })),
            ("toolCallId", s(id)),
            ("toolName", s(&name)),
        ];
        if let Some(parent) = &parent {
            event.push(("parentToolCallId", s(parent)));
        }
        if is_error {
            event
                .push(("error", s(if result.is_empty() { "Claude tool failed" } else { &result })));
        } else {
            event.push(("parameters", args.clone()));
            event.push(("result", s(&result)));
        }
        actions
            .push(ClaudeTurnAction::Tool { event: obj(event).stringify(), args: args.stringify() });
    }

    fn on_result(&mut self, frame: &Json, actions: &mut Vec<ClaudeTurnAction>) {
        let subtype = frame.get("subtype");
        if subtype.and_then(Json::as_str) != Some("success") || is_truthy(frame.get("is_error")) {
            self.failed = true;
            let error = match (
                frame.get("result").and_then(Json::as_str),
                subtype.and_then(Json::as_str),
            ) {
                (Some(result), _) if !result.is_empty() => result.to_owned(),
                (_, Some(subtype)) if !subtype.is_empty() => format!("Claude returned {subtype}"),
                _ => "Claude returned an unsuccessful result".to_owned(),
            };
            actions.push(ClaudeTurnAction::Fail(error));
            return;
        }
        self.usage = ClaudeUsage::add(self.usage.take(), frame);
        if let Some(result) = frame.get("result").and_then(Json::as_str).filter(|r| !r.is_empty()) {
            if self.chunks.concat().is_empty() {
                self.append(actions, result.to_owned(), false);
            }
        }
        if self.background.is_empty() {
            actions.extend(self.settle());
        } else {
            self.terminal_seen = true;
            actions.push(ClaudeTurnAction::ArmDrainCap);
            self.mark_agent_idle(actions);
        }
    }

    fn on_system(&mut self, frame: &Json, actions: &mut Vec<ClaudeTurnAction>) {
        let text = |key: &str| frame.get(key).and_then(Json::as_str);
        match frame.get("subtype").and_then(Json::as_str) {
            Some("task_started") => {
                let agent = is_truthy(frame.get("subagent_type"));
                let kind_type = match frame.get("task_type") {
                    None | Some(Json::Null) => text("subagent_type"),
                    Some(value) => value.as_str(),
                };
                self.register_background(
                    text("task_id"),
                    agent,
                    kind_type,
                    text("description"),
                    text("tool_use_id"),
                    actions,
                );
            }
            Some("task_updated") => {
                let patch = frame.get("patch");
                let status = patch
                    .and_then(|p| p.get("status"))
                    .and_then(Json::as_str)
                    .filter(|s| !s.is_empty());
                if status.is_some_and(|s| TERMINAL_TASK_STATUSES.contains(&s)) {
                    self.settle_background(&[text("task_id")], actions);
                    self.settle_if_ready(actions);
                } else if patch.and_then(|p| p.get("is_backgrounded")) == Some(&Json::Bool(true)) {
                    self.register_background(text("task_id"), false, None, None, None, actions);
                }
            }
            Some("task_notification") => {
                self.settle_background(&[text("task_id"), text("tool_use_id")], actions);
                self.settle_if_ready(actions);
            }
            Some("session_state_changed") => {
                if text("state") == Some("idle") && !self.live_turn() && !self.settling {
                    actions.extend(self.settle());
                }
            }
            Some("status") => {
                if let Some(event) = self.compaction.on_status(frame) {
                    actions.push(ClaudeTurnAction::Compaction(event.stringify()));
                }
            }
            Some("compact_boundary") => {
                if let Some(event) = self.compaction.on_boundary(frame) {
                    actions.push(ClaudeTurnAction::Compaction(event.stringify()));
                }
            }
            Some("permission_denied") => {
                actions.push(ClaudeTurnAction::PermissionDenied(frame.stringify()))
            }
            _ => {}
        }
    }

    fn register_background(
        &mut self,
        id: Option<&str>,
        agent: bool,
        kind_type: Option<&str>,
        description: Option<&str>,
        tool_use_id: Option<&str>,
        actions: &mut Vec<ClaudeTurnAction>,
    ) {
        let Some(id) = id.filter(|id| !id.is_empty()) else { return };
        let tool_use_id = tool_use_id.filter(|t| !t.is_empty());
        let kind_type = kind_type.filter(|t| !t.is_empty());
        let description = description.filter(|d| !d.is_empty());
        // Background work settles through frames that span turns, which a
        // live session cannot attribute: finish this turn the classic way.
        if self.live {
            self.live = false;
            actions.push(ClaudeTurnAction::RetireLive);
        }
        let names = [Some(id), tool_use_id];
        let known = self.background.iter().position(|e| {
            names.iter().flatten().any(|n| *n == e.id || Some(*n) == e.tool_use_id.as_deref())
        });
        match known {
            Some(index) => {
                let known = self.background[index].clone();
                let merged = BackgroundTask {
                    id: if Some(known.id.as_str()) == known.tool_use_id.as_deref()
                        || Some(known.id.as_str()) == tool_use_id
                    {
                        id.to_owned()
                    } else {
                        known.id.clone()
                    },
                    agent: known.agent || agent,
                    tool_use_id: tool_use_id.map(str::to_owned).or(known.tool_use_id.clone()),
                    kind_type: kind_type.map(str::to_owned).or(known.kind_type.clone()),
                    description: description.map(str::to_owned).or(known.description.clone()),
                };
                if merged == known {
                    return;
                }
                self.background.remove(index);
                self.background.push(merged);
            }
            None => self.background.push(BackgroundTask {
                id: id.to_owned(),
                agent,
                tool_use_id: tool_use_id.map(str::to_owned),
                kind_type: kind_type.map(str::to_owned),
                description: description.map(str::to_owned),
            }),
        }
        actions.push(self.background_summary());
    }

    fn settle_background(&mut self, ids: &[Option<&str>], actions: &mut Vec<ClaudeTurnAction>) {
        let before = self.background.len();
        for id in ids.iter().flatten().filter(|id| !id.is_empty()) {
            self.background.retain(|e| e.id != *id && e.tool_use_id.as_deref() != Some(*id));
        }
        if self.background.len() != before {
            actions.push(self.background_summary());
        }
    }

    fn mark_agent_idle(&mut self, actions: &mut Vec<ClaudeTurnAction>) {
        if self.agent_idle || self.background.is_empty() {
            return;
        }
        self.agent_idle = true;
        actions.push(self.background_summary());
    }

    fn settle_if_ready(&mut self, actions: &mut Vec<ClaudeTurnAction>) {
        if self.live_turn() || self.settling || !self.terminal_seen || !self.background.is_empty() {
            return;
        }
        if self.terminal_assistant {
            actions.extend(self.settle());
        } else {
            actions.push(ClaudeTurnAction::ArmPostDrain);
        }
    }

    fn settle(&mut self) -> Vec<ClaudeTurnAction> {
        self.settling = true;
        self.agent_idle = false;
        vec![ClaudeTurnAction::Settle]
    }

    fn background_summary(&self) -> ClaudeTurnAction {
        let summary = |agent: bool| {
            Json::Arr(
                self.background
                    .iter()
                    .filter(|e| e.agent == agent)
                    .map(|e| {
                        let mut fields = vec![("id", s(&e.id))];
                        if let Some(t) = &e.kind_type {
                            fields.push(("type", s(t)));
                        }
                        if let Some(d) = &e.description {
                            fields.push(("description", s(d)));
                        }
                        obj(fields)
                    })
                    .collect(),
            )
        };
        let total = self.background.len();
        ClaudeTurnAction::BackgroundTasks(
            obj(vec![
                ("backgroundAgents", summary(true)),
                ("backgroundShells", summary(false)),
                ("backgroundTotalActive", Json::Num(total as f64)),
                ("backgroundWaitingForDrain", Json::Bool(total > 0)),
                ("agentIdle", Json::Bool(self.agent_idle && total > 0)),
            ])
            .stringify(),
        )
    }
}

/// CoC's name for a Claude tool: its bridged CoC tools without the MCP
/// prefix, the agent tools by their CoC names.
pub fn normalize_tool_name(name: &str) -> String {
    let bare = name.strip_prefix(COC_TOOL_PREFIX).unwrap_or(name);
    match bare {
        "Agent" | "Task" => "task".to_owned(),
        "TaskOutput" => "read_agent".to_owned(),
        other => other.to_owned(),
    }
}

fn normalize_tool_input(name: &str, input: Option<&Json>) -> Json {
    let mut fields = match input {
        Some(Json::Obj(fields)) => fields.clone(),
        _ => Vec::new(),
    };
    let get = |fields: &[(String, Json)], key: &str| {
        fields.iter().find(|(k, _)| k == key).map(|(_, v)| v.clone())
    };
    let set = |fields: &mut Vec<(String, Json)>, key: &str, value: Json| match fields
        .iter_mut()
        .find(|(k, _)| k == key)
    {
        Some((_, slot)) => *slot = value,
        None => fields.push((key.to_owned(), value)),
    };
    if name == "task" {
        let agent_type = match (get(&fields, "subagent_type"), get(&fields, "agent_type")) {
            (Some(Json::Str(t)), _) => t,
            (_, Some(Json::Str(t))) => t,
            _ => "claude".to_owned(),
        };
        set(&mut fields, "agent_type", Json::Str(agent_type));
    } else if name == "read_agent" {
        if !matches!(get(&fields, "agent_id"), Some(Json::Str(_))) {
            if let Some(Json::Str(task)) = get(&fields, "task_id") {
                set(&mut fields, "agent_id", Json::Str(task));
            }
        }
        if let Some(Json::Bool(block)) = get(&fields, "block") {
            if matches!(get(&fields, "wait"), None | Some(Json::Null)) {
                set(&mut fields, "wait", Json::Bool(block));
            }
        }
        if let Some(Json::Num(timeout)) = get(&fields, "timeout") {
            set(&mut fields, "timeout_ms", Json::Num(timeout));
            set(&mut fields, "timeout", Json::Num((timeout / 1000.0).ceil()));
        }
    }
    Json::Obj(fields)
}

/// `stringifyClaudeToolResult`.
pub fn stringify_tool_result(content: Option<&Json>) -> String {
    let Some(content) = content else { return String::new() };
    if let Some(with_images) = serialize_with_images(content) {
        return with_images;
    }
    match content {
        Json::Null => String::new(),
        Json::Str(text) => text.clone(),
        Json::Arr(items) => items
            .iter()
            .map(|i| stringify_tool_result(Some(i)))
            .filter(|t| !t.is_empty())
            .collect::<Vec<_>>()
            .join("\n"),
        Json::Obj(_) => {
            let text = |key: &str| content.get(key).and_then(Json::as_str);
            if text("type") == Some("text") {
                if let Some(t) = text("text") {
                    return t.to_owned();
                }
            }
            if let Some(Json::Arr(items)) = content.get("content") {
                let parts: Vec<String> = items
                    .iter()
                    .map(|i| stringify_tool_result(Some(i)))
                    .filter(|t| !t.is_empty())
                    .collect();
                if !parts.is_empty() {
                    return parts.join("\n");
                }
            }
            if text("status") == Some("async_launched") {
                if let Some(agent) = text("agentId") {
                    let description =
                        text("description").map(|d| format!(": {d}")).unwrap_or_default();
                    return format!("Agent started with agent_id: {agent}{description}");
                }
            }
            let stdout = text("stdout").unwrap_or("");
            let stderr = text("stderr").unwrap_or("");
            if !stdout.is_empty() || !stderr.is_empty() {
                return [stdout, stderr]
                    .iter()
                    .filter(|t| !t.is_empty())
                    .copied()
                    .collect::<Vec<_>>()
                    .join("\n");
            }
            if let Some(output) = text("output") {
                return output.to_owned();
            }
            if let Some(result) = text("result") {
                return result.to_owned();
            }
            content.stringify()
        }
        other => other.stringify(),
    }
}

fn agent_id_in(text: &str) -> Option<String> {
    for label in ["agentId:", "agent_id:"] {
        let mut from = 0;
        while let Some(found) = text[from..].find(label) {
            let start = from + found;
            from = start + label.len();
            // `\b` before the label: not inside a longer word.
            let boundary = text[..start]
                .chars()
                .next_back()
                .is_none_or(|c| !(c.is_ascii_alphanumeric() || c == '_'));
            if !boundary {
                continue;
            }
            let rest = text[from..].trim_start_matches(|c: char| c.is_whitespace());
            let id: String = rest
                .chars()
                .take_while(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | ':' | '-'))
                .collect();
            if !id.is_empty() {
                return Some(id);
            }
        }
    }
    None
}

fn tool_result_metadata(name: &str, content: Option<&Json>, result: &str) -> Option<Json> {
    let record = content.filter(|c| c.is_object());
    let text = |key: &str| record.and_then(|r| r.get(key)).and_then(Json::as_str);
    let mut fields: Vec<(&str, Json)> = Vec::new();
    if name == "task" {
        if let Some(agent) = text("agentId") {
            fields.push(("agent_id", s(agent)));
            fields.push(("agent_ids", Json::Arr(vec![s(agent)])));
        }
        if let Some(agent_type) = text("agentType") {
            fields.push(("agent_type", s(agent_type)));
        }
        for (from, to) in [
            ("status", "agent_status"),
            ("outputFile", "output_file"),
            ("description", "description"),
            ("prompt", "prompt"),
        ] {
            if let Some(value) = text(from) {
                fields.push((to, s(value)));
            }
        }
        if !fields.iter().any(|(k, _)| *k == "agent_id") {
            if let Some(agent) = agent_id_in(result) {
                fields.push(("agent_id", s(&agent)));
                fields.push(("agent_ids", Json::Arr(vec![s(&agent)])));
            }
        }
    } else if name == "read_agent" {
        if let Some(agent) = text("agentId").or_else(|| text("task_id")) {
            fields.push(("agent_id", s(agent)));
        }
        if let Some(status) = text("status") {
            fields.push(("agent_status", s(status)));
        }
        if !fields.iter().any(|(k, _)| *k == "agent_id") {
            if let Some(agent) = agent_id_in(result) {
                fields.push(("agent_id", s(&agent)));
            }
        }
    }
    (!fields.is_empty()).then(|| obj(fields))
}

/// `{ ...target, ...extra }` in place: existing keys keep their position.
fn merge_into(target: &mut Json, extra: Vec<(String, Json)>) {
    let Json::Obj(fields) = target else { return };
    for (key, value) in extra {
        match fields.iter_mut().find(|(k, _)| *k == key) {
            Some((_, slot)) => *slot = value,
            None => fields.push((key, value)),
        }
    }
}

fn frame_type(frame: &Json) -> Option<&str> {
    frame.get("type").and_then(Json::as_str)
}

fn is_system(frame: &Json, subtype: &str) -> bool {
    frame_type(frame) == Some("system")
        && frame.get("subtype").and_then(Json::as_str) == Some(subtype)
}

fn is_assistant(frame: &Json) -> bool {
    frame_type(frame) == Some("assistant")
        && frame.get("message").and_then(|m| m.get("content")).and_then(Json::as_array).is_some()
}

/// JavaScript truthiness.
fn is_truthy(value: Option<&Json>) -> bool {
    match value {
        None | Some(Json::Null) | Some(Json::Bool(false)) => false,
        Some(Json::Num(n)) => *n != 0.0 && !n.is_nan(),
        Some(Json::Str(text)) => !text.is_empty(),
        Some(_) => true,
    }
}

fn js_string(value: &Json) -> String {
    match value {
        Json::Str(text) => text.clone(),
        other => other.stringify(),
    }
}

fn finite(value: &Json) -> bool {
    matches!(value, Json::Num(n) if n.is_finite())
}

/// `typeof v === 'number' && Number.isFinite(v) ? v : 0`.
fn number(value: Option<&Json>) -> f64 {
    match value {
        Some(Json::Num(n)) if n.is_finite() => *n,
        _ => 0.0,
    }
}

fn s(text: &str) -> Json {
    Json::Str(text.to_owned())
}

fn obj(fields: Vec<(&str, Json)>) -> Json {
    Json::Obj(fields.into_iter().map(|(k, v)| (k.to_owned(), v)).collect())
}

#[cfg(test)]
mod tests;
