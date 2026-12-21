//! N-API binding for the Codex service's turn bookkeeping and pure rules
//! (`coc_native_core::codex::{exec_turn, service}`).
//!
//! coc-agent-sdk's Codex service feeds each exec-style event in as JSON text
//! and runs the outputs that come back, in order. The stream, timers, the
//! file-change diff enrichment (working tree reads), the tool bridge and
//! logging stay in TypeScript.

use coc_native_core::codex::exec_turn::{ExecAction, ExecTurn};
use coc_native_core::codex::service;
use coc_native_core::transcripts::json::Json;
use napi::{Error, Result, Status};
use napi_derive::napi;

/// One thing to do, in order. `kind` names it; `text` is set as each kind
/// lists:
/// - `sessionId`: the thread id.
/// - `inventory`: report the tool inventory as unavailable.
/// - `chunk`: reply text, already in the response.
/// - `tool`: a `ToolEvent` as JSON.
/// - `enrich`: a finished file change's `changes` (JSON array); pass the
///   diff-enriched parameters to `enriched` before the next event.
/// - `fail`: the turn failed with this message.
#[napi(object)]
pub struct CodexExecOutput {
    #[napi(ts_type = "'sessionId' | 'inventory' | 'chunk' | 'tool' | 'enrich' | 'fail'")]
    pub kind: String,
    pub text: Option<String>,
}

fn outputs(actions: Vec<ExecAction>) -> Vec<CodexExecOutput> {
    actions
        .into_iter()
        .map(|action| {
            let (kind, text) = match action {
                ExecAction::SessionId(id) => ("sessionId", Some(id)),
                ExecAction::Inventory => ("inventory", None),
                ExecAction::Chunk(text) => ("chunk", Some(text)),
                ExecAction::Tool(event) => ("tool", Some(event)),
                ExecAction::Enrich(changes) => ("enrich", Some(changes)),
                ExecAction::Fail(message) => ("fail", Some(message)),
            };
            CodexExecOutput { kind: kind.to_owned(), text }
        })
        .collect()
}

fn parse(text: &str, what: &str) -> Result<Json> {
    Json::parse(text).ok_or_else(|| Error::new(Status::InvalidArg, format!("{what} is not JSON")))
}

/// One Codex turn as the service reads it.
#[napi]
pub struct NativeCodexExecTurn {
    inner: ExecTurn,
}

#[napi]
impl NativeCodexExecTurn {
    /// `contextWindow`: the model's known context window, or nothing to
    /// leave the context meter unset.
    #[napi(constructor)]
    pub fn new(context_window: Option<f64>) -> Self {
        Self { inner: ExecTurn::new(context_window) }
    }

    /// The reply so far.
    #[napi(getter)]
    pub fn response(&self) -> String {
        self.inner.response()
    }

    /// Tool calls started and not finished yet.
    #[napi(getter)]
    pub fn active_tool_count(&self) -> u32 {
        self.inner.active_tool_count() as u32
    }

    /// The turn's `TokenUsage` as JSON text, once any request reported it.
    #[napi(getter)]
    pub fn token_usage(&self) -> Option<String> {
        self.inner.token_usage()
    }

    /// The turn's `ToolCall` records as a JSON array (`startTime` and
    /// `endTime` in epoch ms).
    #[napi(getter)]
    pub fn tool_calls(&self) -> String {
        self.inner.tool_calls()
    }

    /// One exec-style event (JSON text); `nowMs` stamps tool-call records.
    #[napi]
    pub fn push(&mut self, event_json: String, now_ms: f64) -> Result<Vec<CodexExecOutput>> {
        Ok(outputs(self.inner.push(&parse(&event_json, "event")?, now_ms)))
    }

    /// The diff-enriched parameters (JSON object) an `enrich` output asked for.
    #[napi]
    pub fn enriched(
        &mut self,
        parameters_json: String,
        now_ms: f64,
    ) -> Result<Vec<CodexExecOutput>> {
        Ok(outputs(self.inner.enriched(parse(&parameters_json, "parameters")?, now_ms)))
    }

    /// The stream ended.
    #[napi]
    pub fn finish(&mut self) -> Vec<CodexExecOutput> {
        outputs(self.inner.finish())
    }
}

/// The model id to send Codex; `null` for Codex's own default (no model,
/// `codex-default` / `provider-default`, Claude and Gemini ids).
#[napi]
pub fn codex_normalize_model(model: Option<String>) -> Option<String> {
    service::normalize_model(model.as_deref())
}

/// `codex debug models` output as an `IModelInfo[]` JSON array. Throws when
/// the output is not JSON.
#[napi]
pub fn codex_catalog_models(stdout: String) -> Result<String> {
    service::catalog_models(&stdout).map(|models| models.stringify()).ok_or_else(|| {
        Error::new(Status::InvalidArg, "codex debug models output is not JSON".to_owned())
    })
}

/// An `account/rateLimits/read` result (JSON text) as `IAccountQuotaResult`
/// JSON.
#[napi]
pub fn codex_rate_limits_quota(result_json: String) -> Result<String> {
    Ok(service::rate_limits_quota(&parse(&result_json, "rate limits")?).stringify())
}
