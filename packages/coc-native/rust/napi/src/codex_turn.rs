//! N-API binding for one Codex app-server turn's event translation
//! (`coc_native_core::codex::turn`). Synchronous: the caller feeds each
//! notification as it arrives and yields the events that come back. JSON
//! crosses as text both ways.

use coc_native_core::codex::turn::{self, CodexTurn, TurnEnd};
use coc_native_core::transcripts::json::Json;
use napi_derive::napi;

/// What one notification produced.
#[napi(object)]
pub struct CodexTurnStep {
    /// Exec-style events as JSON text, in order.
    pub events: Vec<String>,
    /// Set once, by this turn's `turn/completed`: `completed`, `failed` or
    /// `interrupted`.
    pub end: Option<String>,
    /// The `turn.completed` or `turn.failed` event that goes with `end`.
    pub end_event: Option<String>,
}

/// One running turn: which notifications belong to it, the exec-style events
/// they become, the summed usage and how it ended.
#[napi]
pub struct NativeCodexTurn {
    inner: CodexTurn,
}

#[napi]
impl NativeCodexTurn {
    #[napi(constructor)]
    pub fn new(thread_id: String, turn_id: String) -> Self {
        Self { inner: CodexTurn::new(thread_id, turn_id) }
    }

    /// Whether this turn's `turn/completed` arrived.
    #[napi(getter)]
    pub fn ended(&self) -> bool {
        self.inner.ended()
    }

    /// Translate one notification; `params` is its JSON text.
    #[napi]
    pub fn push(&mut self, method: String, params: Option<String>) -> CodexTurnStep {
        let step = self.inner.push(&method, params.as_deref());
        let (end, end_event) = match step.end {
            None => (None, None),
            Some(TurnEnd::Completed { event }) => (Some("completed".to_owned()), Some(event)),
            Some(TurnEnd::Failed { event }) => (Some("failed".to_owned()), Some(event)),
            Some(TurnEnd::Interrupted) => (Some("interrupted".to_owned()), None),
        };
        CodexTurnStep { events: step.events, end, end_event }
    }
}

/// SDK-style input (a string, or `text` / `local_image` parts) as app-server
/// `UserInput` items, both as JSON text. `null` for anything else.
#[napi]
pub fn codex_app_server_input(input: String) -> Option<String> {
    Json::parse(&input).and_then(|value| turn::app_server_input(&value))
}
