//! N-API binding for the Copilot run translator (`coc_native_core::copilot::turn`).
//!
//! coc-agent-sdk's `StreamingSession` feeds each Copilot session event in as
//! JSON text and runs the actions that come back, in order. Timers, the
//! session calls, tool-call records and todo reads stay in TypeScript.

use coc_native_core::copilot::{CopilotTurn, CopilotTurnAction};
use coc_native_core::transcripts::json::Json;
use napi::{Error, Result, Status};
use napi_derive::napi;

/// One thing to do, in order. `kind` names it; the other fields are set as
/// each kind lists:
/// - `chunk`: `text`.
/// - `activity`, `startGrace`, `cancelGrace`, `backgroundTasks`,
///   `checkBackgroundTasks` (list the session's tasks, then call
///   `onlyDetachedShellsLeft` when only detached shells run), `readTodos`.
/// - `toolStart`: `id?`, `name?` (bare for CoC's tools), `parentId?`,
///   `json?` (`data.arguments` as JSON text).
/// - `toolComplete`: `id?`, `success`, `json?` (`data.result` as JSON text),
///   `error?`, `parentId?`.
/// - `toolProgress`: `id`, `text?` (the progress message).
/// - `compaction`: `json` (a `ProviderCompactionEvent`).
/// - `contextUsage`: `json` (a `MidTurnTokenUsage`).
/// - `settle`: `text` (the response), `json?` (`TokenUsage`), `turnCount`,
///   `id?` (the first `user.message` event id).
/// - `fail`: `error`.
#[napi(object)]
pub struct CopilotTurnOutput {
    #[napi(
        ts_type = "'chunk' | 'activity' | 'startGrace' | 'cancelGrace' | 'toolStart' | 'toolComplete' | 'toolProgress' | 'compaction' | 'contextUsage' | 'backgroundTasks' | 'checkBackgroundTasks' | 'readTodos' | 'settle' | 'fail'"
    )]
    pub kind: String,
    pub text: Option<String>,
    pub id: Option<String>,
    pub name: Option<String>,
    pub parent_id: Option<String>,
    pub json: Option<String>,
    pub success: Option<bool>,
    pub error: Option<String>,
    pub turn_count: Option<u32>,
}

impl CopilotTurnOutput {
    fn of(kind: &str) -> Self {
        Self {
            kind: kind.to_owned(),
            text: None,
            id: None,
            name: None,
            parent_id: None,
            json: None,
            success: None,
            error: None,
            turn_count: None,
        }
    }
}

fn outputs(actions: Vec<CopilotTurnAction>) -> Vec<CopilotTurnOutput> {
    actions
        .into_iter()
        .map(|action| match action {
            CopilotTurnAction::Chunk(text) => {
                CopilotTurnOutput { text: Some(text), ..CopilotTurnOutput::of("chunk") }
            }
            CopilotTurnAction::Activity => CopilotTurnOutput::of("activity"),
            CopilotTurnAction::StartGrace => CopilotTurnOutput::of("startGrace"),
            CopilotTurnAction::CancelGrace => CopilotTurnOutput::of("cancelGrace"),
            CopilotTurnAction::ToolStart { id, name, parent_id, arguments } => CopilotTurnOutput {
                id,
                name,
                parent_id,
                json: arguments,
                ..CopilotTurnOutput::of("toolStart")
            },
            CopilotTurnAction::ToolComplete { id, success, result, error, parent_id } => {
                CopilotTurnOutput {
                    id,
                    success: Some(success),
                    json: result,
                    error,
                    parent_id,
                    ..CopilotTurnOutput::of("toolComplete")
                }
            }
            CopilotTurnAction::ToolProgress { id, message } => CopilotTurnOutput {
                id: Some(id),
                text: message,
                ..CopilotTurnOutput::of("toolProgress")
            },
            CopilotTurnAction::Compaction(json) => {
                CopilotTurnOutput { json: Some(json), ..CopilotTurnOutput::of("compaction") }
            }
            CopilotTurnAction::ContextUsage(json) => {
                CopilotTurnOutput { json: Some(json), ..CopilotTurnOutput::of("contextUsage") }
            }
            CopilotTurnAction::BackgroundTasks => CopilotTurnOutput::of("backgroundTasks"),
            CopilotTurnAction::CheckBackgroundTasks => {
                CopilotTurnOutput::of("checkBackgroundTasks")
            }
            CopilotTurnAction::ReadTodos => CopilotTurnOutput::of("readTodos"),
            CopilotTurnAction::Settle(result) => CopilotTurnOutput {
                text: Some(result.response),
                json: result.token_usage,
                turn_count: Some(result.turn_count),
                id: result.user_message_event_id,
                ..CopilotTurnOutput::of("settle")
            },
            CopilotTurnAction::Fail(error) => {
                CopilotTurnOutput { error: Some(error), ..CopilotTurnOutput::of("fail") }
            }
        })
        .collect()
}

/// One Copilot run (one `session.send` plus the steers sent into it).
#[napi]
pub struct NativeCopilotTurn {
    inner: CopilotTurn,
}

#[napi]
impl NativeCopilotTurn {
    /// `streams`: the caller streams reply text, so a message that arrived
    /// without deltas is streamed whole.
    #[napi(constructor)]
    pub fn new(streams: bool) -> Self {
        Self { inner: CopilotTurn::new(streams) }
    }

    /// `Streaming` until the first settle or failure, then `Settled` or
    /// `Cancelled`.
    #[napi(getter, ts_return_type = "'Streaming' | 'Settled' | 'Cancelled'")]
    pub fn state(&self) -> &'static str {
        self.inner.state().as_str()
    }

    /// A provider-run compaction is in flight.
    #[napi(getter)]
    pub fn compaction_pending(&self) -> bool {
        self.inner.compaction_pending()
    }

    /// Background tasks started and `session.idle` has not arrived since.
    #[napi(getter)]
    pub fn waiting_for_background_tasks(&self) -> bool {
        self.inner.waiting_for_background_tasks()
    }

    /// `assistant.turn_end` events seen so far.
    #[napi(getter)]
    pub fn turn_count(&self) -> u32 {
        self.inner.turn_count()
    }

    /// One session event as JSON text. `now` is `Date.now()`, used only to
    /// name a compaction that carries no id.
    #[napi]
    pub fn push(&mut self, event_json: String, now: f64) -> Result<Vec<CopilotTurnOutput>> {
        let event = Json::parse(&event_json)
            .ok_or_else(|| Error::new(Status::InvalidArg, "event is not JSON"))?;
        Ok(outputs(self.inner.push(&event, now)))
    }

    /// About to send a steer: false once the run stopped streaming.
    #[napi]
    pub fn steer_started(&mut self) -> bool {
        self.inner.steer_started()
    }

    /// The steer's send failed.
    #[napi]
    pub fn steer_failed(&mut self) -> Vec<CopilotTurnOutput> {
        outputs(self.inner.steer_failed())
    }

    /// After `checkBackgroundTasks`: only detached shells still run, so the
    /// reply is final.
    #[napi]
    pub fn only_detached_shells_left(&mut self) -> Vec<CopilotTurnOutput> {
        outputs(self.inner.only_detached_shells_left())
    }

    /// The turn-end grace timer fired.
    #[napi]
    pub fn grace_fired(&mut self) -> Vec<CopilotTurnOutput> {
        outputs(self.inner.grace_fired())
    }

    /// The run failed outside the event stream (send error, timeout).
    #[napi]
    pub fn fail(&mut self, message: String) -> Vec<CopilotTurnOutput> {
        outputs(self.inner.fail(&message))
    }
}
