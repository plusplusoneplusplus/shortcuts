//! N-API binding for the Claude turn translator (`coc_native_core::claude::turn`).
//!
//! coc-agent-sdk's Claude service feeds each stream-json frame from the CLI in
//! as JSON text, in two halves (`push`, then `process` unless the turn was
//! aborted in between), and runs the actions that come back, in order.
//! Timers, the live session, the input gate, context-usage requests,
//! `ToolCall` records and logging stay in TypeScript.

use coc_native_core::claude::{ClaudeTurn, ClaudeTurnAction};
use coc_native_core::transcripts::json::Json;
use napi::{Error, Result, Status};
use napi_derive::napi;

/// One thing to do, in order. `kind` names it; the other fields are set as
/// each kind lists:
/// - `chunk`: `text` (reply text, already in the response).
/// - `sessionId`: `text` (the session id the CLI named).
/// - `inventory`: `json?` (the `init` frame; absent = inventory unavailable).
/// - `tool`: `json` (a `ToolEvent`), `args` (the call's recorded arguments).
/// - `backgroundTasks`: `json` (the `onBackgroundTasksChanged` summary).
/// - `retireLive`, `armDrainCap`, `armPostDrain`, `settle`.
/// - `fail`: `text` (the error).
/// - `compaction`: `json` (a `ProviderCompactionEvent`).
/// - `rateLimit`: `json` (the rate-limit info).
/// - `permissionDenied`: `json` (the frame).
#[napi(object)]
pub struct ClaudeTurnOutput {
    #[napi(
        ts_type = "'chunk' | 'sessionId' | 'inventory' | 'tool' | 'backgroundTasks' | 'retireLive' | 'armDrainCap' | 'armPostDrain' | 'settle' | 'fail' | 'compaction' | 'rateLimit' | 'permissionDenied'"
    )]
    pub kind: String,
    pub text: Option<String>,
    pub json: Option<String>,
    pub args: Option<String>,
}

impl ClaudeTurnOutput {
    fn of(kind: &str) -> Self {
        Self { kind: kind.to_owned(), text: None, json: None, args: None }
    }

    fn text(kind: &str, text: String) -> Self {
        Self { text: Some(text), ..Self::of(kind) }
    }

    fn json(kind: &str, json: String) -> Self {
        Self { json: Some(json), ..Self::of(kind) }
    }
}

fn outputs(actions: Vec<ClaudeTurnAction>) -> Vec<ClaudeTurnOutput> {
    actions
        .into_iter()
        .map(|action| match action {
            ClaudeTurnAction::Chunk(text) => ClaudeTurnOutput::text("chunk", text),
            ClaudeTurnAction::SessionId(id) => ClaudeTurnOutput::text("sessionId", id),
            ClaudeTurnAction::Inventory(frame) => {
                ClaudeTurnOutput { json: frame, ..ClaudeTurnOutput::of("inventory") }
            }
            ClaudeTurnAction::Tool { event, args } => ClaudeTurnOutput {
                json: Some(event),
                args: Some(args),
                ..ClaudeTurnOutput::of("tool")
            },
            ClaudeTurnAction::BackgroundTasks(json) => {
                ClaudeTurnOutput::json("backgroundTasks", json)
            }
            ClaudeTurnAction::RetireLive => ClaudeTurnOutput::of("retireLive"),
            ClaudeTurnAction::ArmDrainCap => ClaudeTurnOutput::of("armDrainCap"),
            ClaudeTurnAction::ArmPostDrain => ClaudeTurnOutput::of("armPostDrain"),
            ClaudeTurnAction::Settle => ClaudeTurnOutput::of("settle"),
            ClaudeTurnAction::Fail(error) => ClaudeTurnOutput::text("fail", error),
            ClaudeTurnAction::Compaction(json) => ClaudeTurnOutput::json("compaction", json),
            ClaudeTurnAction::RateLimit(json) => ClaudeTurnOutput::json("rateLimit", json),
            ClaudeTurnAction::PermissionDenied(json) => {
                ClaudeTurnOutput::json("permissionDenied", json)
            }
        })
        .collect()
}

fn parse(text: &str, what: &str) -> Result<Json> {
    Json::parse(text).ok_or_else(|| Error::new(Status::InvalidArg, format!("{what} is not JSON")))
}

/// One Claude turn (one prompt plus the steers sent into it).
#[napi]
pub struct NativeClaudeTurn {
    inner: ClaudeTurn,
}

#[napi]
impl NativeClaudeTurn {
    /// `promptUuid`: the uuid sent with the prompt. `sessionId`: the id the
    /// turn starts on. `live`: the turn runs on a live session that stays
    /// open after it.
    #[napi(constructor)]
    pub fn new(prompt_uuid: String, session_id: String, live: bool) -> Self {
        Self { inner: ClaudeTurn::new(prompt_uuid, session_id, live) }
    }

    /// The reply so far.
    #[napi(getter)]
    pub fn response(&self) -> String {
        self.inner.response()
    }

    #[napi(getter)]
    pub fn has_chunks(&self) -> bool {
        self.inner.has_chunks()
    }

    /// Tool calls started this turn.
    #[napi(getter)]
    pub fn started_tool_count(&self) -> u32 {
        self.inner.started_tool_count() as u32
    }

    /// Tool calls started and not answered yet.
    #[napi(getter)]
    pub fn active_tool_count(&self) -> u32 {
        self.inner.active_tool_count() as u32
    }

    #[napi(getter)]
    pub fn background_task_count(&self) -> u32 {
        self.inner.background_task_count() as u32
    }

    /// The CLI took the prompt.
    #[napi(getter)]
    pub fn accepted(&self) -> bool {
        self.inner.accepted()
    }

    /// The prompt's transcript uuid: the turn's rewind anchor.
    #[napi(getter)]
    pub fn user_message_event_id(&self) -> Option<String> {
        self.inner.user_message_event_id().map(str::to_owned)
    }

    /// The session id the turn runs on now.
    #[napi(getter)]
    pub fn session_id(&self) -> String {
        self.inner.session_id().to_owned()
    }

    /// The turn's `TokenUsage` as JSON text, once known.
    #[napi(getter)]
    pub fn token_usage(&self) -> Option<String> {
        self.inner.token_usage().map(|usage| usage.stringify())
    }

    /// First half of a frame (JSON text): prompt delivery, session id, tool
    /// inventory.
    #[napi]
    pub fn push(&mut self, frame_json: String) -> Result<Vec<ClaudeTurnOutput>> {
        Ok(outputs(self.inner.push(parse(&frame_json, "frame")?)))
    }

    /// Second half of the frame given to `push`.
    #[napi]
    pub fn process(&mut self) -> Vec<ClaudeTurnOutput> {
        outputs(self.inner.process())
    }

    /// May a steer join this turn now?
    #[napi]
    pub fn steer_allowed(&self) -> bool {
        self.inner.steer_allowed()
    }

    /// A steer went into the turn's input.
    #[napi]
    pub fn steer_pushed(&mut self) -> Vec<ClaudeTurnOutput> {
        outputs(self.inner.steer_pushed())
    }

    /// The post-drain quiet window ended.
    #[napi]
    pub fn post_drain_fired(&mut self) -> Vec<ClaudeTurnOutput> {
        outputs(self.inner.post_drain_fired())
    }

    /// The user stopped a finished reply's background tasks; `null` when
    /// there is nothing to stop.
    #[napi]
    pub fn stop_background_tasks(&mut self) -> Option<Vec<ClaudeTurnOutput>> {
        self.inner.stop_background_tasks().map(outputs)
    }

    /// The turn is over: its background tasks are dropped.
    #[napi]
    pub fn teardown(&mut self) -> Vec<ClaudeTurnOutput> {
        outputs(self.inner.teardown())
    }

    /// Fold a `get_context_usage` reply (JSON text) into the turn's usage.
    #[napi]
    pub fn add_context_usage(&mut self, context_json: String) -> Result<()> {
        self.inner.add_context_usage(&parse(&context_json, "context usage")?);
        Ok(())
    }
}
