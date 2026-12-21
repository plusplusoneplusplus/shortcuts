//! N-API binding for the Copilot request decisions (`core::copilot::request`).
//!
//! coc-agent-sdk's `RequestRunner` asks these before and around its session
//! calls; the calls themselves and callbacks stay there.

use coc_native_core::copilot::quota;
use coc_native_core::copilot::request::{
    self, AnswerOutcome, McpServerFacts, McpServersChoice, ModelFallback, PermissionRoute,
    RequestFacts,
};
use coc_native_core::transcripts::json::Json;
use napi_derive::napi;

/// One request's choices. Extra roots are resolved here against the working
/// directory (Node's `path.resolve`).
#[napi(object)]
pub struct CopilotRequestFacts {
    pub has_model: bool,
    pub has_reasoning_effort: bool,
    pub streaming: bool,
    pub has_chunk_callback: bool,
    /// The request's working directory; relative roots resolve against it,
    /// else against this process's working directory.
    pub working_directory: Option<String>,
    /// `additionalDirectories` as given; absent when not given.
    pub additional_directories: Option<Vec<String>>,
    /// `readOnlyDirectories` as given; absent when not given.
    pub read_only_directories: Option<Vec<String>>,
    pub has_plugin_directories: bool,
    /// `loadDefaultMcpConfig !== false`.
    pub load_default_mcp: bool,
    /// `mcpServers` was given (even `{}`).
    pub has_explicit_mcp: bool,
    /// CoC's data folder (`~/.coc`).
    pub coc_home: String,
    /// `os.tmpdir()`.
    pub temp_dir: String,
    /// `process.platform`.
    pub platform: String,
}

/// The read-only sandbox (`options.update({ sandboxConfig })`).
#[napi(object)]
pub struct CopilotSandboxPolicy {
    pub readwrite_paths: Vec<String>,
    pub readonly_paths: Vec<String>,
}

/// How the session is set up.
#[napi(object)]
pub struct CopilotSessionPlan {
    /// Model and effort go through `setModel` after the session exists.
    pub set_model_after_create: bool,
    pub streaming: bool,
    /// Absent: leave `instructionDirectories` out.
    pub instruction_directories: Option<Vec<String>>,
    /// `permissions.paths.add`, in order.
    pub allow_paths: Vec<String>,
    pub sandbox: Option<CopilotSandboxPolicy>,
    /// `options.update({ installedPlugins: [] })`.
    pub isolate_plugins: bool,
    /// Read the effective MCP config.
    pub load_mcp: bool,
}

#[napi]
pub fn copilot_plan_session(facts: CopilotRequestFacts) -> CopilotSessionPlan {
    let win32 = facts.platform == "win32";
    let working_directory = facts.working_directory.as_deref();
    let plan = request::plan_session(&RequestFacts {
        has_model: facts.has_model,
        has_reasoning_effort: facts.has_reasoning_effort,
        streaming: facts.streaming,
        has_chunk_callback: facts.has_chunk_callback,
        additional_directories: request::resolve_roots(
            win32,
            working_directory,
            facts.additional_directories.as_deref(),
        ),
        read_only_directories: request::resolve_roots(
            win32,
            working_directory,
            facts.read_only_directories.as_deref(),
        ),
        has_plugin_directories: facts.has_plugin_directories,
        load_default_mcp: facts.load_default_mcp,
        has_explicit_mcp: facts.has_explicit_mcp,
        coc_home: facts.coc_home,
        temp_dir: facts.temp_dir,
    });
    CopilotSessionPlan {
        set_model_after_create: plan.set_model_after_create,
        streaming: plan.streaming,
        instruction_directories: plan.instruction_directories,
        allow_paths: plan.allow_paths,
        sandbox: plan.sandbox.map(|sandbox| CopilotSandboxPolicy {
            readwrite_paths: sandbox.readwrite_paths,
            readonly_paths: sandbox.readonly_paths,
        }),
        isolate_plugins: plan.isolate_plugins,
        load_mcp: plan.load_mcp,
    }
}

/// `use` the effective servers, `disable` (send `{}`) or `omit` the field.
#[napi(ts_return_type = "'use' | 'disable' | 'omit'")]
pub fn copilot_mcp_servers_choice(effective_count: u32, explicit_empty: bool) -> &'static str {
    match request::mcp_servers_choice(effective_count as usize, explicit_empty) {
        McpServersChoice::Use => "use",
        McpServersChoice::Disable => "disable",
        McpServersChoice::Omit => "omit",
    }
}

/// Whether the turn takes the streaming path.
#[napi]
pub fn copilot_uses_streaming(streaming: bool, has_chunk_callback: bool, timeout_ms: f64) -> bool {
    request::uses_streaming(streaming, has_chunk_callback, timeout_ms)
}

/// Who answers a permission request.
#[napi(ts_return_type = "'approve-once' | 'reject' | 'handler'")]
pub fn copilot_permission_route(
    is_coc_tool: bool,
    has_read_only_directories: bool,
    requests_sandbox_bypass: bool,
) -> &'static str {
    match request::permission_route(is_coc_tool, has_read_only_directories, requests_sandbox_bypass)
    {
        PermissionRoute::ApproveOnce => "approve-once",
        PermissionRoute::Reject => "reject",
        PermissionRoute::Handler => "handler",
    }
}

/// A configured MCP server, for the OAuth probe.
#[napi(object)]
pub struct CopilotMcpServerFacts {
    pub name: String,
    /// The config's `type`.
    pub kind: Option<String>,
    /// The host's auth router owns it.
    pub routed: bool,
}

/// Remote servers to probe for OAuth, in order.
#[napi]
pub fn copilot_oauth_probe_servers(servers: Vec<CopilotMcpServerFacts>) -> Vec<String> {
    let servers: Vec<McpServerFacts> = servers
        .into_iter()
        .map(|server| McpServerFacts {
            name: server.name,
            kind: server.kind,
            routed: server.routed,
        })
        .collect();
    request::oauth_probe_servers(&servers)
}

/// The CLI refused the turn because the account has no such model.
#[napi]
pub fn is_copilot_model_unavailable_error(message: String) -> bool {
    request::is_model_unavailable_error(&message)
}

/// `reply`, `tools-only` (success with an empty reply) or `no-response`.
#[napi(ts_return_type = "'reply' | 'tools-only' | 'no-response'")]
pub fn copilot_answer_outcome(response_is_empty: bool, turn_count: u32) -> &'static str {
    match request::answer_outcome(response_is_empty, turn_count) {
        AnswerOutcome::Reply => "reply",
        AnswerOutcome::ToolsOnly => "tools-only",
        AnswerOutcome::NoResponse => "no-response",
    }
}

/// Default models the account lost, for one runner.
#[napi]
pub struct NativeCopilotModelFallback {
    inner: ModelFallback,
}

#[napi]
impl NativeCopilotModelFallback {
    #[napi(constructor)]
    #[allow(clippy::new_without_default)]
    pub fn new() -> Self {
        Self { inner: ModelFallback::new() }
    }

    /// Start this turn on Auto (a default model already known to be gone).
    #[napi]
    pub fn start_on_auto(&self, model: Option<String>, model_is_default: bool) -> bool {
        self.inner.start_on_auto(model.as_deref(), model_is_default)
    }

    /// The turn failed with `error`: run it again on Auto, remembering the model.
    #[napi]
    pub fn retry_on_auto(
        &mut self,
        model: Option<String>,
        model_is_default: bool,
        effective_model: Option<String>,
        error: String,
    ) -> bool {
        self.inner.retry_on_auto(
            model.as_deref(),
            model_is_default,
            effective_model.as_deref(),
            &error,
        )
    }
}

/// `account.getQuota`'s result (JSON text) with each `remainingPercentage`
/// as a clamped 0-1 fraction (`null` where `Number()` gives `NaN`).
#[napi]
pub fn copilot_normalize_account_quota(raw_json: String) -> String {
    let raw = Json::parse(&raw_json).unwrap_or(Json::Null);
    quota::normalize_account_quota(&raw).stringify()
}

/// A compaction reply's `contextWindow` (JSON text) as CoC's context fields,
/// or `null` when it carries no usable numbers.
#[napi]
pub fn copilot_compact_context_usage(context_window_json: Option<String>) -> Option<String> {
    let window = context_window_json.as_deref().and_then(Json::parse);
    quota::compact_context_usage(window.as_ref()).map(|usage| usage.stringify())
}
