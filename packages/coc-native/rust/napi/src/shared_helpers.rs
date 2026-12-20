use coc_native_core::shared_helpers as core;
use napi::{Error, Result, Status};
use napi_derive::napi;

#[napi(object)]
#[allow(dead_code)]
pub struct BrowserCommand {
    #[napi(
        js_name = "action",
        ts_type = "'tabs' | 'open' | 'select' | 'snapshot' | 'read' | 'click' | 'type' | 'select_option' | 'press' | 'scroll' | 'navigate' | 'wait' | 'screenshot' | 'eval' | 'frames' | 'paste_html' | 'request_human'"
    )]
    pub action: serde_json::Value,
    #[napi(js_name = "tab", ts_type = "string")]
    pub tab: Option<String>,
    #[napi(js_name = "ref", ts_type = "string")]
    pub r#ref: Option<String>,
    #[napi(js_name = "frame", ts_type = "string")]
    pub frame: Option<String>,
    #[napi(js_name = "url", ts_type = "string")]
    pub url: Option<String>,
    #[napi(js_name = "text", ts_type = "string")]
    pub text: Option<String>,
    #[napi(js_name = "value", ts_type = "string")]
    pub value: Option<String>,
    #[napi(js_name = "key", ts_type = "string")]
    pub key: Option<String>,
    #[napi(js_name = "direction", ts_type = "string")]
    pub direction: Option<String>,
    #[napi(js_name = "ms", ts_type = "number")]
    pub ms: Option<f64>,
    #[napi(js_name = "js", ts_type = "string")]
    pub js: Option<String>,
    #[napi(js_name = "all", ts_type = "boolean")]
    pub all: Option<bool>,
    #[napi(js_name = "offset", ts_type = "number")]
    pub offset: Option<f64>,
    #[napi(js_name = "newTab", ts_type = "boolean")]
    pub new_tab: Option<bool>,
    #[napi(js_name = "submit", ts_type = "boolean")]
    pub submit: Option<bool>,
    #[napi(js_name = "format", ts_type = "'jpeg' | 'png'")]
    pub format: Option<serde_json::Value>,
    #[napi(js_name = "view", ts_type = "boolean")]
    pub view: Option<bool>,
    #[napi(js_name = "html", ts_type = "string")]
    pub html: Option<String>,
    #[napi(js_name = "replaceClipboard", ts_type = "boolean")]
    pub replace_clipboard: Option<bool>,
}

#[napi(object)]
#[allow(dead_code)]
pub struct BrowserControlElement {
    #[napi(js_name = "ref", ts_type = "string")]
    pub r#ref: String,
    #[napi(js_name = "role", ts_type = "string")]
    pub role: String,
    #[napi(js_name = "name", ts_type = "string")]
    pub name: String,
    #[napi(js_name = "depth", ts_type = "number")]
    pub depth: f64,
    #[napi(js_name = "checked", ts_type = "boolean")]
    pub checked: Option<bool>,
    #[napi(js_name = "frame", ts_type = "string")]
    pub frame: Option<String>,
}

#[napi(object)]
#[allow(dead_code)]
pub struct BrowserControlFrame {
    #[napi(js_name = "id", ts_type = "string")]
    pub id: String,
    #[napi(js_name = "parent", ts_type = "string")]
    pub parent: Option<String>,
    #[napi(js_name = "origin", ts_type = "string")]
    pub origin: String,
    #[napi(js_name = "name", ts_type = "string")]
    pub name: String,
    #[napi(js_name = "document", ts_type = "string")]
    pub document: String,
    #[napi(js_name = "status", ts_type = "'ready' | 'loading' | 'unavailable'")]
    pub status: serde_json::Value,
    #[napi(js_name = "depth", ts_type = "number")]
    pub depth: f64,
}

#[napi(object)]
#[allow(dead_code)]
pub struct BrowserControlTab {
    #[napi(js_name = "id", ts_type = "string")]
    pub id: String,
    #[napi(js_name = "title", ts_type = "string")]
    pub title: String,
    #[napi(js_name = "url", ts_type = "string")]
    pub url: String,
    #[napi(js_name = "engine", ts_type = "'electron' | 'webview2' | 'wkwebview'")]
    pub engine: serde_json::Value,
}

#[napi(object)]
#[allow(dead_code)]
pub struct BrowserCommandResult {
    #[napi(js_name = "tab", ts_type = "string")]
    pub tab: Option<String>,
    #[napi(js_name = "title", ts_type = "string")]
    pub title: Option<String>,
    #[napi(js_name = "url", ts_type = "string")]
    pub url: Option<String>,
    #[napi(js_name = "tabs", ts_type = "BrowserControlTab[]")]
    pub tabs: Option<serde_json::Value>,
    #[napi(js_name = "elements", ts_type = "BrowserControlElement[]")]
    pub elements: Option<serde_json::Value>,
    #[napi(js_name = "interactiveElements", ts_type = "BrowserControlElement[]")]
    pub interactive_elements: Option<serde_json::Value>,
    #[napi(js_name = "frames", ts_type = "BrowserControlFrame[]")]
    pub frames: Option<serde_json::Value>,
    #[napi(js_name = "frame", ts_type = "string")]
    pub frame: Option<String>,
    #[napi(js_name = "document", ts_type = "string")]
    pub document: Option<String>,
    #[napi(js_name = "truncated", ts_type = "string")]
    pub truncated: Option<String>,
    #[napi(js_name = "text", ts_type = "string")]
    pub text: Option<String>,
    #[napi(js_name = "textTotal", ts_type = "number")]
    pub text_total: Option<f64>,
    #[napi(js_name = "value", ts_type = "unknown")]
    pub value: Option<serde_json::Value>,
    #[napi(js_name = "valueJson", ts_type = "string")]
    pub value_json: Option<String>,
    #[napi(js_name = "valueTruncated", ts_type = "boolean")]
    pub value_truncated: Option<bool>,
    #[napi(js_name = "handoffNote", ts_type = "string")]
    pub handoff_note: Option<String>,
    #[napi(js_name = "image", ts_type = "{ data: string; mimeType: 'image/jpeg' | 'image/png' }")]
    pub image: Option<serde_json::Value>,
}

#[napi(object)]
#[allow(dead_code)]
pub struct BrowserCommandRequest {
    #[napi(js_name = "id", ts_type = "string")]
    pub id: String,
    #[napi(js_name = "turnId", ts_type = "string")]
    pub turn_id: Option<String>,
    #[napi(js_name = "workspaceId", ts_type = "string")]
    pub workspace_id: String,
    #[napi(js_name = "processId", ts_type = "string")]
    pub process_id: String,
    #[napi(js_name = "command", ts_type = "BrowserCommand")]
    pub command: serde_json::Value,
    #[napi(js_name = "selectedTab", ts_type = "string")]
    pub selected_tab: Option<String>,
    #[napi(js_name = "framesEnabled", ts_type = "boolean")]
    pub frames_enabled: Option<bool>,
    #[napi(js_name = "richPasteEnabled", ts_type = "boolean")]
    pub rich_paste_enabled: Option<bool>,
    #[napi(js_name = "humanTakeoverEnabled", ts_type = "boolean")]
    pub human_takeover_enabled: Option<bool>,
    #[napi(js_name = "cursorOverlayEnabled", ts_type = "boolean")]
    pub cursor_overlay_enabled: Option<bool>,
    #[napi(js_name = "validateAfterTakeover", ts_type = "boolean")]
    pub validate_after_takeover: Option<bool>,
}

#[napi(object)]
#[allow(dead_code)]
pub struct BrowserNavigationPrompt {
    #[napi(js_name = "checkId", ts_type = "string")]
    pub check_id: String,
    #[napi(js_name = "workspaceId", ts_type = "string")]
    pub workspace_id: String,
    #[napi(js_name = "processId", ts_type = "string")]
    pub process_id: String,
    #[napi(js_name = "turnId", ts_type = "string")]
    pub turn_id: String,
    #[napi(js_name = "site", ts_type = "string")]
    pub site: String,
    #[napi(js_name = "url", ts_type = "string")]
    pub url: String,
}

#[napi(object)]
#[allow(dead_code)]
pub struct BrowserTakeoverState {
    #[napi(js_name = "workspaceId", ts_type = "string")]
    pub workspace_id: String,
    #[napi(js_name = "processId", ts_type = "string")]
    pub process_id: String,
    #[napi(js_name = "turnId", ts_type = "string")]
    pub turn_id: String,
    #[napi(js_name = "routingRef", ts_type = "string")]
    pub routing_ref: String,
    #[napi(js_name = "viewIds", ts_type = "string[]")]
    pub view_ids: Option<serde_json::Value>,
    #[napi(
        js_name = "status",
        ts_type = "'agent' | 'taking-over' | 'human' | 'checking' | 'terminated'"
    )]
    pub status: serde_json::Value,
    #[napi(js_name = "reason", ts_type = "string")]
    pub reason: Option<String>,
    #[napi(js_name = "error", ts_type = "string")]
    pub error: Option<String>,
}

#[napi(object)]
#[allow(dead_code)]
pub struct BrowserAnnotationPayloadSelection {
    #[napi(js_name = "type", ts_type = "'selection'")]
    pub r#type: serde_json::Value,
    #[napi(js_name = "kind", ts_type = "'element' | 'area'")]
    pub kind: serde_json::Value,
    #[napi(js_name = "rect", ts_type = "{ x: number; y: number; width: number; height: number }")]
    pub rect: serde_json::Value,
    #[napi(js_name = "tag", ts_type = "string")]
    pub tag: Option<String>,
    #[napi(js_name = "immediate", ts_type = "boolean")]
    pub immediate: bool,
    #[napi(
        js_name = "page",
        ts_type = "{ url: string; title: string; viewport: { width: number; height: number; devicePixelRatio: number } }"
    )]
    pub page: serde_json::Value,
    #[napi(
        js_name = "element",
        ts_type = "{ selector: string | null; shadowHosts: (string | null)[]; tag: string; id: string;\n        classes: string[]; text: string; outerHTML: string }"
    )]
    pub element: Option<serde_json::Value>,
}

#[napi(object)]
#[allow(dead_code)]
pub struct BrowserAnnotationComment {
    #[napi(js_name = "number", ts_type = "number")]
    pub number: f64,
    #[napi(js_name = "comment", ts_type = "string")]
    pub comment: String,
    #[napi(js_name = "selection", ts_type = "BrowserAnnotationPayloadSelection")]
    pub selection: serde_json::Value,
}

#[napi(object)]
#[allow(dead_code)]
pub struct AutoProviderAvailability {
    #[napi(js_name = "enabled", ts_type = "boolean")]
    pub enabled: bool,
    #[napi(js_name = "available", ts_type = "boolean")]
    pub available: bool,
    #[napi(js_name = "error", ts_type = "string")]
    pub error: Option<String>,
    #[napi(js_name = "reason", ts_type = "string")]
    pub reason: Option<String>,
}

#[napi(object)]
#[allow(dead_code)]
pub struct AutoProviderQuotaCheck {
    #[napi(
        js_name = "status",
        ts_type = "'passed' | 'failed' | 'disabled' | 'missing' | 'not_checked' | 'unlimited'"
    )]
    pub status: serde_json::Value,
    #[napi(js_name = "minimumRemainingPercent", ts_type = "number")]
    pub minimum_remaining_percent: f64,
    #[napi(js_name = "remainingPercent", ts_type = "number")]
    pub remaining_percent: Option<f64>,
    #[napi(js_name = "quotaType", ts_type = "string")]
    pub quota_type: Option<String>,
    #[napi(js_name = "quotaTypes", ts_type = "string[]")]
    pub quota_types: Option<serde_json::Value>,
    #[napi(js_name = "reason", ts_type = "string")]
    pub reason: String,
}

#[napi(object)]
#[allow(dead_code)]
pub struct AutoProviderRuleDecision {
    #[napi(
        js_name = "provider",
        ts_type = "'copilot' | 'codex' | 'claude' | 'opencode' | 'freehand'"
    )]
    pub provider: serde_json::Value,
    #[napi(js_name = "ruleEnabled", ts_type = "boolean")]
    pub rule_enabled: bool,
    #[napi(js_name = "providerEnabled", ts_type = "boolean")]
    pub provider_enabled: bool,
    #[napi(js_name = "providerAvailable", ts_type = "boolean")]
    pub provider_available: bool,
    #[napi(js_name = "eligible", ts_type = "boolean")]
    pub eligible: bool,
    #[napi(js_name = "selected", ts_type = "boolean")]
    pub selected: bool,
    #[napi(js_name = "reason", ts_type = "string")]
    pub reason: String,
    #[napi(js_name = "availabilityReason", ts_type = "string")]
    pub availability_reason: Option<String>,
    #[napi(js_name = "normalThreshold", ts_type = "AutoProviderQuotaCheck")]
    pub normal_threshold: serde_json::Value,
    #[napi(js_name = "weeklyGuard", ts_type = "AutoProviderQuotaCheck & { enabled: boolean }")]
    pub weekly_guard: serde_json::Value,
    #[napi(js_name = "warnings", ts_type = "string[]")]
    pub warnings: serde_json::Value,
}

#[napi(object)]
#[allow(dead_code)]
pub struct AutoProviderFallbackDecision {
    #[napi(
        js_name = "provider",
        ts_type = "'copilot' | 'codex' | 'claude' | 'opencode' | 'freehand'"
    )]
    pub provider: serde_json::Value,
    #[napi(js_name = "used", ts_type = "boolean")]
    pub used: bool,
    #[napi(js_name = "providerEnabled", ts_type = "boolean")]
    pub provider_enabled: bool,
    #[napi(js_name = "providerAvailable", ts_type = "boolean")]
    pub provider_available: bool,
    #[napi(js_name = "reason", ts_type = "string")]
    pub reason: String,
    #[napi(js_name = "warnings", ts_type = "string[]")]
    pub warnings: serde_json::Value,
}

#[napi(object)]
#[allow(dead_code)]
pub struct AutoProviderResolutionResult {
    #[napi(
        js_name = "provider",
        ts_type = "'copilot' | 'codex' | 'claude' | 'opencode' | 'freehand'"
    )]
    pub provider: Option<serde_json::Value>,
    #[napi(js_name = "selectedByAuto", ts_type = "boolean")]
    pub selected_by_auto: bool,
    #[napi(js_name = "fallbackUsed", ts_type = "boolean")]
    pub fallback_used: bool,
    #[napi(js_name = "error", ts_type = "string")]
    pub error: Option<String>,
    #[napi(js_name = "decisions", ts_type = "AutoProviderRuleDecision[]")]
    pub decisions: serde_json::Value,
    #[napi(js_name = "fallback", ts_type = "AutoProviderFallbackDecision")]
    pub fallback: Option<serde_json::Value>,
    #[napi(js_name = "warnings", ts_type = "string[]")]
    pub warnings: serde_json::Value,
}

#[napi(object)]
#[allow(dead_code)]
pub struct ResolveAutoProviderOptions {
    #[napi(
        js_name = "providerAvailability",
        ts_type = "Partial<Record<'copilot' | 'codex' | 'claude' | 'opencode' | 'freehand', AutoProviderAvailability>>"
    )]
    pub provider_availability: serde_json::Value,
    #[napi(js_name = "quotaData", ts_type = "AgentProvidersQuotaResponse | null")]
    pub quota_data: Option<serde_json::Value>,
    #[napi(js_name = "quotaStale", ts_type = "boolean")]
    pub quota_stale: Option<bool>,
}

#[napi(object)]
#[allow(dead_code)]
pub struct UsageLimitRetryState {
    #[napi(js_name = "provider", ts_type = "string")]
    pub provider: String,
    #[napi(js_name = "failedAt", ts_type = "string")]
    pub failed_at: String,
    #[napi(js_name = "firesAt", ts_type = "string")]
    pub fires_at: String,
    #[napi(js_name = "resetsAt", ts_type = "string")]
    pub resets_at: Option<String>,
    #[napi(js_name = "resetSource", ts_type = "'error' | 'quota' | 'backoff'")]
    pub reset_source: serde_json::Value,
    #[napi(js_name = "attempt", ts_type = "number")]
    pub attempt: f64,
    #[napi(js_name = "wakeupId", ts_type = "string")]
    pub wakeup_id: String,
}

#[napi(object)]
#[allow(dead_code)]
pub struct ProviderQuotaType {
    #[napi(js_name = "type", ts_type = "string")]
    pub r#type: String,
    #[napi(js_name = "isUnlimitedEntitlement", ts_type = "boolean")]
    pub is_unlimited_entitlement: bool,
    #[napi(js_name = "usedRequests", ts_type = "number")]
    pub used_requests: f64,
    #[napi(js_name = "entitlementRequests", ts_type = "number")]
    pub entitlement_requests: f64,
    #[napi(js_name = "remainingPercentage", ts_type = "number")]
    pub remaining_percentage: f64,
    #[napi(js_name = "usageAllowedWithExhaustedQuota", ts_type = "boolean")]
    pub usage_allowed_with_exhausted_quota: bool,
    #[napi(js_name = "overage", ts_type = "number")]
    pub overage: f64,
    #[napi(js_name = "resetDate", ts_type = "string")]
    pub reset_date: Option<String>,
}

#[napi(object)]
#[allow(dead_code)]
pub struct ProviderQuotaResult {
    #[napi(js_name = "id", ts_type = "'copilot' | 'codex' | 'claude' | 'opencode' | 'freehand'")]
    pub id: serde_json::Value,
    #[napi(js_name = "quotaTypes", ts_type = "ProviderQuotaType[]")]
    pub quota_types: serde_json::Value,
    #[napi(js_name = "error", ts_type = "string")]
    pub error: Option<String>,
}

#[napi(object)]
#[allow(dead_code)]
pub struct AgentProvidersQuotaResponse {
    #[napi(js_name = "providers", ts_type = "ProviderQuotaResult[]")]
    pub providers: serde_json::Value,
    #[napi(js_name = "lastUpdated", ts_type = "string | null")]
    pub last_updated: serde_json::Value,
}

#[napi(object)]
#[allow(dead_code)]
pub struct RepoEventFilter {
    #[napi(
        js_name = "field",
        ts_type = "'author' | 'title' | 'body' | 'base' | 'head' | 'labels' | 'draft' | 'merged' | 'tag' | 'workflow' | 'conclusion' | 'branch'"
    )]
    pub field: serde_json::Value,
    #[napi(
        js_name = "op",
        ts_type = "'equals' | 'contains' | 'starts_with' | 'one_of' | 'not_one_of' | 'matches'"
    )]
    pub op: serde_json::Value,
    #[napi(js_name = "value", ts_type = "string | string[]")]
    pub value: serde_json::Value,
}

#[napi(object)]
#[allow(dead_code)]
pub struct RepoEventTrigger {
    #[napi(js_name = "event", ts_type = "'pull_request' | 'issues' | 'release' | 'workflow_run'")]
    pub event: serde_json::Value,
    #[napi(js_name = "actions", ts_type = "string[]")]
    pub actions: Option<serde_json::Value>,
    #[napi(js_name = "filters", ts_type = "RepoEventFilter[]")]
    pub filters: Option<serde_json::Value>,
}

#[napi(object)]
#[allow(dead_code)]
pub struct RepoEvent {
    #[napi(js_name = "event", ts_type = "'pull_request' | 'issues' | 'release' | 'workflow_run'")]
    pub event: serde_json::Value,
    #[napi(js_name = "action", ts_type = "string")]
    pub action: String,
    #[napi(js_name = "repo", ts_type = "string")]
    pub repo: String,
    #[napi(js_name = "number", ts_type = "number")]
    pub number: f64,
    #[napi(js_name = "url", ts_type = "string")]
    pub url: String,
    #[napi(js_name = "occurredAt", ts_type = "string")]
    pub occurred_at: String,
    #[napi(js_name = "dedupeKey", ts_type = "string")]
    pub dedupe_key: String,
    #[napi(js_name = "author", ts_type = "string")]
    pub author: Option<String>,
    #[napi(js_name = "title", ts_type = "string")]
    pub title: Option<String>,
    #[napi(js_name = "body", ts_type = "string")]
    pub body: Option<String>,
    #[napi(js_name = "base", ts_type = "string")]
    pub base: Option<String>,
    #[napi(js_name = "head", ts_type = "string")]
    pub head: Option<String>,
    #[napi(js_name = "headSha", ts_type = "string")]
    pub head_sha: Option<String>,
    #[napi(js_name = "labels", ts_type = "string[]")]
    pub labels: Option<serde_json::Value>,
    #[napi(js_name = "label", ts_type = "string")]
    pub label: Option<String>,
    #[napi(js_name = "assignee", ts_type = "string")]
    pub assignee: Option<String>,
    #[napi(js_name = "draft", ts_type = "boolean")]
    pub draft: Option<bool>,
    #[napi(js_name = "merged", ts_type = "boolean")]
    pub merged: Option<bool>,
    #[napi(js_name = "tag", ts_type = "string")]
    pub tag: Option<String>,
    #[napi(js_name = "workflow", ts_type = "string")]
    pub workflow: Option<String>,
    #[napi(js_name = "conclusion", ts_type = "string")]
    pub conclusion: Option<String>,
    #[napi(js_name = "branch", ts_type = "string")]
    pub branch: Option<String>,
}

#[napi(object)]
#[allow(dead_code)]
pub struct CiFixCheck {
    #[napi(js_name = "name", ts_type = "string")]
    pub name: String,
    #[napi(js_name = "detailsUrl", ts_type = "string")]
    pub details_url: Option<String>,
}

#[napi(object)]
#[allow(dead_code)]
pub struct CiFixOtherChecks {
    #[napi(js_name = "cancelledChecks", ts_type = "readonly CiFixCheck[]")]
    pub cancelled_checks: Option<serde_json::Value>,
    #[napi(js_name = "pendingChecks", ts_type = "readonly CiFixCheck[]")]
    pub pending_checks: Option<serde_json::Value>,
}

#[napi]
pub fn shared_helper(operation: String, args_json: String) -> Result<String> {
    let args = serde_json::from_str(&args_json)
        .map_err(|error| Error::new(Status::InvalidArg, error.to_string()))?;
    let result =
        core::call(&operation, &args).map_err(|error| Error::new(Status::InvalidArg, error))?;
    serde_json::to_string(&result)
        .map_err(|error| Error::new(Status::GenericFailure, error.to_string()))
}

#[napi]
pub fn shared_helper_data() -> String {
    core::data().to_string()
}
