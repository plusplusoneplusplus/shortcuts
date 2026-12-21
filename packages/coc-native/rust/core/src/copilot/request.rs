//! What one Copilot request asks of its session, sans IO (layer 5 step 8
//! slice 5c).
//!
//! coc-agent-sdk's `RequestRunner` creates or resumes a session on the
//! Copilot CLI, configures it, runs one turn and closes it. The decisions
//! behind that live here: which choices go into the session config and which
//! are applied after it exists, the directory access policy, plugin
//! isolation, whether MCP servers are loaded, whether the turn streams, how a
//! permission request is routed, which remote MCP servers get an OAuth probe,
//! when a default model the account lost is swapped for Auto, and what an
//! empty answer means. The runner keeps the session calls, callbacks, path
//! resolution (Node's `path.resolve`) and logging.

use std::collections::HashSet;
use std::path::Path;

use coc_base::workspace::Host;

/// Copilot's own router; every account has it.
pub const AUTO_MODEL: &str = "auto";

/// A turn longer than this streams even when nobody reads the chunks, so the
/// turn engine's idle and wall-clock timers watch it.
pub const STREAMING_TIMEOUT_THRESHOLD_MS: f64 = 120_000.0;

/// The caller's choices for one request, paths already resolved.
#[derive(Debug, Clone, Default)]
pub struct RequestFacts {
    pub has_model: bool,
    pub has_reasoning_effort: bool,
    pub streaming: bool,
    pub has_chunk_callback: bool,
    /// Writable extra roots (`additionalDirectories`), resolved; `None` when
    /// the caller passed none.
    pub additional_directories: Option<Vec<String>>,
    /// Read-only roots (`readOnlyDirectories`), resolved; `None` when absent.
    pub read_only_directories: Option<Vec<String>>,
    /// `pluginDirectories` was given (even empty).
    pub has_plugin_directories: bool,
    /// `loadDefaultMcpConfig` was not `false`.
    pub load_default_mcp: bool,
    /// `mcpServers` was given (even `{}`).
    pub has_explicit_mcp: bool,
    /// CoC's data folder (`~/.coc`), writable under a read-only sandbox.
    pub coc_home: String,
    /// The OS temp folder, writable under a read-only sandbox.
    pub temp_dir: String,
}

/// The filesystem sandbox a request with read-only roots runs in.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SandboxPolicy {
    pub readwrite_paths: Vec<String>,
    pub readonly_paths: Vec<String>,
}

/// How the session is set up.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SessionPlan {
    /// Model and effort together go through `setModel` after the session
    /// exists, not into its config (the CLI applies effort only that way).
    pub set_model_after_create: bool,
    /// Ask for `assistant.message_delta` events.
    pub streaming: bool,
    /// Roots searched for custom instructions (`AGENTS.md`, ...); `None`
    /// leaves the field out.
    pub instruction_directories: Option<Vec<String>>,
    /// Paths added with `permissions.paths.add`, in order.
    pub allow_paths: Vec<String>,
    /// The sandbox to switch on after the paths, when there are read-only roots.
    pub sandbox: Option<SandboxPolicy>,
    /// Turn off the CLI's natively installed plugins (`installedPlugins: []`).
    pub isolate_plugins: bool,
    /// Read the effective MCP config (defaults and/or explicit servers).
    pub load_mcp: bool,
}

/// Every writable and read-only root once, in order (the TypeScript `Set`).
fn accessible_directories(facts: &RequestFacts) -> Vec<String> {
    let mut seen = HashSet::new();
    facts
        .additional_directories
        .iter()
        .flatten()
        .chain(facts.read_only_directories.iter().flatten())
        .filter(|directory| seen.insert(directory.as_str()))
        .cloned()
        .collect()
}

/// The session set-up for a request.
pub fn plan_session(facts: &RequestFacts) -> SessionPlan {
    let accessible = accessible_directories(facts);
    let instruction_directories = (!accessible.is_empty()
        || facts.additional_directories.is_some()
        || facts.read_only_directories.is_some())
    .then(|| accessible.clone());
    let sandbox = facts
        .read_only_directories
        .as_ref()
        .filter(|read_only| !read_only.is_empty() && !accessible.is_empty())
        .map(|read_only| SandboxPolicy {
            readwrite_paths: facts
                .additional_directories
                .iter()
                .flatten()
                .cloned()
                .chain([facts.coc_home.clone(), facts.temp_dir.clone()])
                .collect(),
            readonly_paths: read_only.clone(),
        });
    SessionPlan {
        set_model_after_create: facts.has_model && facts.has_reasoning_effort,
        streaming: facts.streaming || facts.has_chunk_callback,
        instruction_directories,
        allow_paths: accessible,
        sandbox,
        isolate_plugins: facts.has_plugin_directories,
        load_mcp: facts.load_default_mcp || facts.has_explicit_mcp,
    }
}

/// What the session gets for MCP servers once the config is read.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum McpServersChoice {
    /// The effective servers.
    Use,
    /// An empty map: the caller turned MCP off with `mcpServers: {}`.
    Disable,
    /// Leave the field out.
    Omit,
}

/// `effective_count` servers came out of the config; `explicit_empty` is an
/// explicit `mcpServers: {}`.
pub fn mcp_servers_choice(effective_count: usize, explicit_empty: bool) -> McpServersChoice {
    if effective_count > 0 {
        McpServersChoice::Use
    } else if explicit_empty {
        McpServersChoice::Disable
    } else {
        McpServersChoice::Omit
    }
}

/// Whether the turn runs on the streaming path (needs a session with `on`
/// and `send`, which the caller checks).
pub fn uses_streaming(streaming: bool, has_chunk_callback: bool, timeout_ms: f64) -> bool {
    streaming || has_chunk_callback || timeout_ms > STREAMING_TIMEOUT_THRESHOLD_MS
}

/// Who answers a permission request.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PermissionRoute {
    /// CoC's own bridged tools run without a prompt.
    ApproveOnce,
    /// A command asking to leave the read-only sandbox is refused.
    Reject,
    /// The host's handler (behind the dangerous-command guard) decides.
    Handler,
}

pub fn permission_route(
    is_coc_tool: bool,
    has_read_only_directories: bool,
    requests_sandbox_bypass: bool,
) -> PermissionRoute {
    if is_coc_tool {
        PermissionRoute::ApproveOnce
    } else if has_read_only_directories && requests_sandbox_bypass {
        PermissionRoute::Reject
    } else {
        PermissionRoute::Handler
    }
}

/// A configured MCP server, for the OAuth probe.
#[derive(Debug, Clone)]
pub struct McpServerFacts {
    pub name: String,
    pub kind: Option<String>,
    /// The host's auth router already owns this server.
    pub routed: bool,
}

/// Remote (`http`/`sse`) servers the host does not route, in order: their
/// OAuth needs are probed right after the session starts.
pub fn oauth_probe_servers(servers: &[McpServerFacts]) -> Vec<String> {
    servers
        .iter()
        .filter(|server| matches!(server.kind.as_deref(), Some("http" | "sse")) && !server.routed)
        .map(|server| server.name.clone())
        .collect()
}

/// `/Model "[^"]+" is not available/i`: the CLI refuses a turn this way,
/// before running it, when the account has no such model.
pub fn is_model_unavailable_error(message: &str) -> bool {
    // JavaScript's non-unicode `i` never folds a non-ASCII letter onto ASCII,
    // so ASCII lowercasing matches it exactly.
    let lower = message.to_ascii_lowercase();
    let mut from = 0;
    while let Some(found) = lower[from..].find("model \"") {
        let name_start = from + found + "model \"".len();
        if let Some(close) = lower[name_start..].find('"') {
            if close > 0 && lower[name_start + close..].starts_with("\" is not available") {
                return true;
            }
        }
        from = name_start;
    }
    false
}

/// Default models the account turned out not to have, for one runner: later
/// turns on them start on Auto instead of failing first. A model the user
/// picked is never swapped.
#[derive(Debug, Clone, Default)]
pub struct ModelFallback {
    /// The CLI's own default (no model given) was unavailable once.
    cli_default_unavailable: bool,
    unavailable_defaults: HashSet<String>,
}

impl ModelFallback {
    pub fn new() -> Self {
        Self::default()
    }

    fn is_default(model: Option<&str>, model_is_default: bool) -> bool {
        model.is_none() || model_is_default
    }

    /// Start this turn on Auto: a default model already known to be gone.
    pub fn start_on_auto(&self, model: Option<&str>, model_is_default: bool) -> bool {
        Self::is_default(model, model_is_default)
            && match model {
                Some(model) => self.unavailable_defaults.contains(model),
                None => self.cli_default_unavailable,
            }
    }

    /// The turn failed with `error`. `true`: it never started on an
    /// unavailable default model, so remember that and run it again on Auto.
    pub fn retry_on_auto(
        &mut self,
        model: Option<&str>,
        model_is_default: bool,
        effective_model: Option<&str>,
        error: &str,
    ) -> bool {
        if !Self::is_default(model, model_is_default)
            || effective_model == Some(AUTO_MODEL)
            || !is_model_unavailable_error(error)
        {
            return false;
        }
        match model {
            Some(model) => {
                self.unavailable_defaults.insert(model.to_owned());
            }
            None => self.cli_default_unavailable = true,
        }
        true
    }
}

/// What a finished turn's answer means.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AnswerOutcome {
    /// A reply.
    Reply,
    /// No text, but the turn ran (tool-only work): success with an empty reply.
    ToolsOnly,
    /// Nothing at all: `No response received from Copilot SDK`.
    NoResponse,
}

pub fn answer_outcome(response_is_empty: bool, turn_count: u32) -> AnswerOutcome {
    if !response_is_empty {
        AnswerOutcome::Reply
    } else if turn_count > 0 {
        AnswerOutcome::ToolsOnly
    } else {
        AnswerOutcome::NoResponse
    }
}

/// The read-only root a file write would land in, if any.
///
/// The CLI's sandbox is the first guard, but it can let a write through (its
/// working directory is writable by default, and built-in file tools only ask
/// to bypass a policy it knows), so writes are also checked here. A target is
/// refused when it is inside a read-only root and not inside a writable root
/// that itself sits inside that read-only root: the more specific root wins.
/// Roots and targets are compared as given and, where they exist, through
/// their real paths (`/tmp` vs `/private/tmp`).
pub fn read_only_write_root<'a>(
    targets: &[String],
    writable_roots: &[String],
    read_only_roots: &'a [String],
) -> Option<&'a str> {
    let host = Host::current();
    let spellings = |path: &str| -> Vec<String> {
        let mut out = vec![path.to_owned()];
        if let Some(real) = real_path_of(path) {
            if real != path {
                out.push(real);
            }
        }
        out
    };
    let within = |target: &str, root: &str| {
        spellings(target)
            .iter()
            .any(|t| spellings(root).iter().any(|r| host.is_within_directory(t, r)))
    };
    targets.iter().filter(|t| !t.is_empty()).find_map(|target| {
        read_only_roots.iter().find_map(|read_only| {
            let blocked = within(target, read_only)
                && !writable_roots.iter().any(|writable| {
                    writable != read_only && within(writable, read_only) && within(target, writable)
                });
            blocked.then_some(read_only.as_str())
        })
    })
}

/// The real path of `path`, through its nearest existing ancestor when it
/// does not exist yet (a file about to be created).
fn real_path_of(path: &str) -> Option<String> {
    let path = Path::new(path);
    let mut rest = Vec::new();
    let mut current = path;
    loop {
        if let Ok(real) = std::fs::canonicalize(current) {
            let mut out = real;
            for part in rest.iter().rev() {
                out.push(part);
            }
            return Some(out.to_string_lossy().into_owned());
        }
        rest.push(current.file_name()?.to_owned());
        current = current.parent()?;
    }
}

#[cfg(test)]
mod tests;
