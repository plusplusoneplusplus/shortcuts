//! Data contracts shared by the agent SDK and native code.

use serde::{Deserialize, Serialize};
use serde_json::Value;

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
#[cfg_attr(feature = "napi", napi_derive::napi(string_enum = "lowercase"))]
pub enum AgentMessageMode {
    Append,
    Replace,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
#[cfg_attr(feature = "napi", napi_derive::napi(string_enum = "lowercase"))]
pub enum AgentAttachmentKind {
    File,
    Directory,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "kebab-case")]
#[cfg_attr(feature = "napi", napi_derive::napi(string_enum = "kebab-case"))]
pub enum AgentToolEventKind {
    ToolStart,
    ToolComplete,
    ToolFailed,
    ToolProgress,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
#[cfg_attr(feature = "napi", napi_derive::napi(string_enum = "lowercase"))]
pub enum AgentCostSource {
    Native,
    Estimated,
    Mixed,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
#[cfg_attr(feature = "napi", napi_derive::napi(string_enum = "lowercase"))]
pub enum AgentCompactionPhase {
    Started,
    Completed,
    Failed,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
#[cfg_attr(feature = "napi", napi_derive::napi(string_enum = "lowercase"))]
pub enum AgentCompactionTrigger {
    Threshold,
    Overflow,
    Other,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
#[cfg_attr(feature = "napi", napi_derive::napi(string_enum = "lowercase"))]
pub enum AgentCompactionExecution {
    Background,
    Blocking,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(feature = "napi", napi_derive::napi(object))]
pub struct AIInvocationResult {
    pub success: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub response: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(feature = "napi", napi_derive::napi(object))]
/// Request for user input from the agent (enables SDK built-in ask_user tool).
pub struct UserInputRequest {
    ///  The question to ask the user
    pub question: String,
    ///  Optional choices for multiple-choice questions
    #[serde(skip_serializing_if = "Option::is_none")]
    pub choices: Option<Vec<String>>,
    /// Whether to allow freeform text input in addition to choices.
    /// @default true
    #[serde(skip_serializing_if = "Option::is_none")]
    pub allow_freeform: Option<bool>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(feature = "napi", napi_derive::napi(object))]
/// Response to a user input request.
pub struct UserInputResponse {
    ///  The user's answer
    pub answer: String,
    ///  Whether the answer was freeform (not from choices)
    pub was_freeform: bool,
}

#[derive(Clone, Debug, PartialEq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(feature = "napi", napi_derive::napi(object))]
pub struct TokenCostBreakdown {
    pub input_usd: f64,
    pub cached_input_usd: f64,
    pub cache_write_usd: f64,
    pub output_usd: f64,
}

#[derive(Clone, Debug, PartialEq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(feature = "napi", napi_derive::napi(object))]
/// Aggregated token usage data from SDK events.
///
/// Accumulated from provider usage events:
/// - Copilot `assistant.usage` events (per-turn) and `session.usage_info`
///   events (session-level quota info)
/// - Codex `turn.completed.usage` events (per-turn totals; Codex has no native
///   context-window signal, so `tokenLimit`/`currentTokens` are derived from the
///   model registry and the thread's rollout `token_count` event)
/// - Claude `result.usage` events plus optional `getContextUsage()` context
///   window data
pub struct TokenUsage {
    ///  Total input tokens consumed across all turns
    pub input_tokens: f64,
    ///  Total output tokens generated across all turns
    pub output_tokens: f64,
    ///  Total cache-read tokens across all turns
    pub cache_read_tokens: f64,
    ///  Total cache-write tokens across all turns
    pub cache_write_tokens: f64,
    ///  Sum of inputTokens + outputTokens
    pub total_tokens: f64,
    ///  Provider-reported non-USD billing units, such as Copilot premium request units
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cost: Option<f64>,
    ///  Provider-native USD cost, such as Claude total_cost_usd
    #[serde(skip_serializing_if = "Option::is_none")]
    pub actual_usd_cost: Option<f64>,
    ///  Estimated USD token cost derived from published Copilot per-token pricing
    #[serde(skip_serializing_if = "Option::is_none")]
    pub estimated_usd_cost: Option<f64>,
    ///  Native-first USD cost selected for display: actualUsdCost when present, else estimatedUsdCost
    #[serde(skip_serializing_if = "Option::is_none")]
    pub displayed_usd_cost: Option<f64>,
    ///  Source used for displayedUsdCost
    #[serde(skip_serializing_if = "Option::is_none")]
    pub displayed_usd_cost_source: Option<AgentCostSource>,
    ///  Estimated USD token cost by billing category
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cost_breakdown: Option<TokenCostBreakdown>,
    ///  Pricing table source for estimatedUsdCost
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pricing_source: Option<String>,
    ///  True when one or more models did not have a matching pricing table entry
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pricing_unavailable: Option<bool>,
    ///  Cumulative duration in ms across all turns (if reported by the SDK)
    #[serde(skip_serializing_if = "Option::is_none")]
    pub duration: Option<f64>,
    ///  Number of assistant.usage events received (one per turn)
    pub turn_count: f64,
    ///  Session-level token limit (last seen from session.usage_info)
    #[serde(skip_serializing_if = "Option::is_none")]
    pub token_limit: Option<f64>,
    ///  Session-level current token count (last seen from session.usage_info)
    #[serde(skip_serializing_if = "Option::is_none")]
    pub current_tokens: Option<f64>,
    ///  Tokens consumed by the system prompt (from session.usage_info breakdown)
    #[serde(skip_serializing_if = "Option::is_none")]
    pub system_tokens: Option<f64>,
    ///  Tokens consumed by tool definitions (from session.usage_info breakdown)
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tool_definitions_tokens: Option<f64>,
    ///  Tokens consumed by conversation history (from session.usage_info breakdown)
    #[serde(skip_serializing_if = "Option::is_none")]
    pub conversation_tokens: Option<f64>,
}

#[derive(Clone, Debug, PartialEq, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(feature = "napi", napi_derive::napi(object))]
pub struct PartialTokenUsage {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub input_tokens: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub output_tokens: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cache_read_tokens: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cache_write_tokens: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub total_tokens: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cost: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub actual_usd_cost: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub estimated_usd_cost: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub displayed_usd_cost: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub displayed_usd_cost_source: Option<AgentCostSource>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cost_breakdown: Option<TokenCostBreakdown>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pricing_source: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pricing_unavailable: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub duration: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub turn_count: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub token_limit: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub current_tokens: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub system_tokens: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tool_definitions_tokens: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub conversation_tokens: Option<f64>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[cfg_attr(feature = "napi", napi_derive::napi(object))]
/// Configuration for customizing the system message on a Copilot SDK session.
///
/// - `append` — Keeps the SDK's default system message and appends your content after it.
/// - `replace` — Replaces the entire default system message with your own.
pub struct SystemMessageConfig {
    ///  How the content interacts with the default system message.
    pub mode: AgentMessageMode,
    ///  The system message content to append or use as replacement.
    pub content: String,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(feature = "napi", napi_derive::napi(object))]
/// File or directory attachment for SDK messages.
/// The SDK send-side accepts a missing display name, but its persisted session
/// resume schema requires one for every attachment.
pub struct Attachment {
    #[serde(rename = "type")]
    #[cfg_attr(feature = "napi", napi(js_name = "type"))]
    ///  Attachment type: file or directory
    pub kind: AgentAttachmentKind,
    ///  Absolute path to the file or directory
    pub path: String,
    ///  Display name shown to the AI and persisted for SDK session resume
    pub display_name: String,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(feature = "napi", napi_derive::napi(object))]
/// Tool execution lifecycle event emitted during streaming.
pub struct ToolEvent {
    #[serde(rename = "type")]
    #[cfg_attr(feature = "napi", napi(js_name = "type"))]
    pub kind: AgentToolEventKind,
    pub tool_call_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tool_name: Option<String>,
    /// Parent tool call ID when this tool is executed by a subagent
    /// (typically nested under a `task` tool call).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub parent_tool_call_id: Option<String>,
    #[cfg_attr(feature = "napi", napi(ts_type = "Record<string, unknown>"))]
    ///  Tool input parameters (for 'tool-start' events).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub parameters: Option<std::collections::HashMap<String, Value>>,
    ///  Tool output result (for 'tool-complete' events).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub result: Option<String>,
    ///  Error message (for 'tool-failed' events).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    /// Latest human-readable progress message (for 'tool-progress' events).
    ///
    /// Provider-neutral: emitted only by providers that report progress while a
    /// tool is still running (today Copilot's `tool.execution_progress`). Only
    /// the newest message is carried — never a history.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub progress_message: Option<String>,
}

/// Event emitted when an MCP server requires OAuth authentication during a
/// Copilot SDK session.
///
/// @experimental
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(feature = "napi", napi_derive::napi(object))]
pub struct McpOAuthEvent {
    /// Display name of the MCP server requiring OAuth.
    pub server_name: String,
    /// URL of the MCP server requiring OAuth.
    pub server_url: String,
    /// Authorization URL the user must open in a browser to complete the
    /// OAuth flow. Undefined if cached tokens are valid or the proactive
    /// login RPC is not exposed by the SDK build in use.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub authorization_url: Option<String>,
    /// Unique identifier for this OAuth request (matches the SDK event id).
    pub request_id: String,
    /// SDK session that emitted the event.
    pub session_id: String,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(feature = "napi", napi_derive::napi(object))]
/// Lifecycle of a compaction the provider ran on its own inside a turn
/// (Copilot infinite sessions, Claude Code auto-compact, Codex and Freehand
/// auto-compaction). CoC's explicit `/compact` runs do not use this: they go
/// through `ISDKService.compactSession`.
///
/// Events with the same `id` describe one compaction: `started` (only from
/// providers that announce it), then `completed` or `failed`. A provider that
/// reports compaction only after the fact sends just the terminal event.
pub struct ProviderCompactionEvent {
    ///  Stable for one compaction attempt within the turn.
    pub id: String,
    pub phase: AgentCompactionPhase,
    /// What started it: `threshold` (context crossed the provider's automatic
    /// threshold), `overflow` (the model rejected an over-long request) or
    /// `other`.
    pub trigger: AgentCompactionTrigger,
    ///  `background` when the turn keeps running while it compacts.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub execution: Option<AgentCompactionExecution>,
    ///  Context tokens before compaction, when known.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tokens_before: Option<f64>,
    ///  Context tokens after compaction (terminal events), when known.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tokens_after: Option<f64>,
    ///  Failure reason (for `failed`).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(feature = "napi", napi_derive::napi(object))]
/// SDK availability check result
pub struct SdkAvailabilityResult {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error_code: Option<String>,
    ///  Whether the SDK is available and can be used
    pub available: bool,
    ///  Path to the SDK if found
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sdk_path: Option<String>,
    ///  Error message if not available
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(feature = "napi", napi_derive::napi(object))]
/// Minimal model descriptor that every SDK provider must supply.
/// `ModelInfo` (model-info.ts) satisfies it structurally.
pub struct IModelInfo {
    ///  Unique model identifier (e.g. 'gpt-4.1', 'claude-sonnet-4.6')
    pub id: String,
    ///  Human-readable model name
    pub name: String,
    /// Provider-supplied model description (e.g. Claude CLI's
    /// "Sonnet 4.6 · Best for everyday tasks"). Used for alias/family matching
    /// when a configured model id is not an exact catalog id.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    /// Reasoning-effort levels this model supports, when the provider advertises
    /// them (e.g. `['low', 'medium', 'high', 'xhigh']`). Omitted or empty means
    /// the model exposes no selectable effort levels, so effort is left to the
    /// provider default. Surfaced by the admin model/effort-tier UIs.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub supported_reasoning_efforts: Option<Vec<String>>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(feature = "napi", napi_derive::napi(object))]
/// Availability check result returned by any SDK provider.
/// `SDKAvailabilityResult` (types.ts) satisfies it structurally.
pub struct IAvailabilityResult {
    ///  Whether the provider is available and ready
    pub available: bool,
    ///  Human-readable error message when not available
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error_code: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(feature = "napi", napi_derive::napi(object))]
/// Invocation result returned by any SDK provider's sendMessage call.
/// `SDKInvocationResult` (types.ts) satisfies it structurally.
pub struct IInvocationResult {
    ///  Whether the invocation completed without error
    pub success: bool,
    ///  Response text from the AI (populated on success)
    #[serde(skip_serializing_if = "Option::is_none")]
    pub response: Option<String>,
    ///  Error message (populated on failure)
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    ///  Session ID used for this request, if a session was created
    #[serde(skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
    ///  Model that the provider actually used. Omitted means provider default.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub effective_model: Option<String>,
    ///  Aggregated token usage / provider diagnostics, when the provider reports them.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub token_usage: Option<TokenUsage>,
    /// Provider-native id of the user message that began this turn — the durable
    /// anchor for history rewind, persisted onto the user turn's `sdkEventId` and
    /// handed back to {@link ISDKService.rewindSession}.
    ///
    /// Each provider supplies its own flavour of id:
    /// - copilot — the `user.message` event id from the live event stream
    /// - claude  — the user message's transcript uuid (`forkSession`'s `upToMessageId`)
    /// - codex   — never populated; codex has no rewind primitive
    ///
    /// Undefined means the turn is simply not rewindable.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub user_message_event_id: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(feature = "napi", napi_derive::napi(object))]
/// Result of a successful {@link ISDKService.rewindSession} call (AC-02).
///
/// Reports how many provider events the truncation dropped and echoes the anchor
/// event id it truncated to (that event and everything after it are removed).
pub struct RewindResult {
    ///  Number of provider events removed by the truncation.
    pub events_removed: f64,
    ///  The anchor event id truncated to — this event and all later ones are gone.
    pub up_to_event_id: String,
    /// Set only by providers whose rewind is a *fork* rather than an in-place
    /// truncate: Claude branches the transcript into a brand-new session and
    /// leaves the original untouched on disk, so the caller must swap this id
    /// onto the process's `sdkSessionId` for the conversation to continue on the
    /// rewound branch. Providers that truncate in place leave this undefined —
    /// their session id is unchanged.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub new_session_id: Option<String>,
}

/// Result of a successful {@link ISDKService.compactSession} call (AC-01).
///
/// Mirrors the Copilot SDK's `HistoryCompactResult`: it reports whether the
/// compaction ran, how much context the summarization reclaimed, and the summary
/// text it produced. Unlike {@link RewindResult}, compaction summarizes older
/// turns in place rather than truncating to an anchor — so there is no event id.
/// `summaryContent` is omitted when the provider produced no summary (e.g. a
/// no-op or failed compaction).
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(feature = "napi", napi_derive::napi(object))]
pub struct CompactResult {
    /// Whether compaction completed successfully.
    pub success: bool,
    /// Number of tokens freed by compaction.
    pub tokens_removed: f64,
    /// Number of messages removed (summarized away) during compaction.
    pub messages_removed: f64,
    /// Summary text produced by compaction; omitted when none was produced.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub summary_content: Option<String>,
    /// Context usage measured AFTER compaction rewrote the transcript. Omitted
    /// when the provider exposes no post-compaction read; the caller then derives
    /// the new total by subtracting `tokensRemoved`.
    #[cfg_attr(feature = "napi", napi(ts_type = "Partial<TokenUsage>"))]
    #[serde(skip_serializing_if = "Option::is_none")]
    pub context_usage: Option<PartialTokenUsage>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(feature = "napi", napi_derive::napi(object))]
/// Options for a {@link ISDKService.prewarm} call.
///
/// Prewarm spins up (or keeps alive) the provider client process for the next
/// turn without creating a session. `warmKey` is a provider-neutral scope key:
/// together with the provider it forms the warm-client key, so a prewarm and the
/// follow-up send for the same conversation reuse one client.
pub struct PrewarmOptions {
    /// Provider-neutral warm scope key. CoC supplies the conversation process id.
    pub warm_key: String,
    /// Working directory for the warm client process and per-turn execution
    /// context. This is not part of the warm-client key.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub working_directory: Option<String>,
    ///  Pin the warm client (no idle TTL); see `SendMessageOptions.pinWarm`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pin_warm: Option<bool>,
    ///  The chat's environment variables, so the warm process starts with them (`SendMessageOptions.environmentVariables`).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub environment_variables: Option<std::collections::HashMap<String, String>>,
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn optional_fields_remain_absent_and_false_is_preserved() {
        let value = json!({"question": "Choose", "allowFreeform": false});
        let request: UserInputRequest = serde_json::from_value(value.clone()).unwrap();
        assert_eq!(serde_json::to_value(request).unwrap(), value);
    }

    #[test]
    fn tool_events_preserve_the_typescript_discriminator() {
        let value = json!({
            "type": "tool-start",
            "toolCallId": "call-1",
            "parameters": {"key": "value"}
        });
        let event: ToolEvent = serde_json::from_value(value.clone()).unwrap();
        assert_eq!(serde_json::to_value(event).unwrap(), value);
        assert!(serde_json::from_value::<ToolEvent>(json!({
            "type": "unexpected",
            "toolCallId": "call-1"
        }))
        .is_err());
    }
}
