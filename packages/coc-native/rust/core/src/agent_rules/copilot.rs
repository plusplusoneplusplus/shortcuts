//! What CoC sends a Copilot session and reads from its answers
//! (`copilot-cli/client.ts`, `streaming-session.ts`,
//! `copilot-background-shells.ts`, `copilot-sdk-service.ts`).

use super::{list, text, trimmed};
use crate::copilot::quota::compact_context_usage;
use crate::ralph::json::Js;
use crate::transcripts::json::Json;

/// The other `SessionConfig` fields the pinned SDK sends unchanged. Anything
/// not listed here or mapped in [`session_params`] is dropped, as the SDK
/// drops unknown keys.
const SAME_NAME_KEYS: [&str; 50] = [
    "allowedModels",
    "name",
    "clientName",
    "allowMultipleToolCalls",
    "reasoningSummary",
    "toolSearch",
    "imageGeneration",
    "provider",
    "capi",
    "providers",
    "models",
    "enableSessionTelemetry",
    "enableCitations",
    "enableFileChangeTracking",
    "sessionLimits",
    "autopilot",
    "modelCapabilities",
    "askUserVariant",
    "githubMcpToolConfig",
    "trustWorkingDirectory",
    "additionalDirectories",
    "mcpOAuthTokenStorage",
    "authClientIdMetadataUrl",
    "customAgentsLocalOnly",
    "defaultAgent",
    "agent",
    "enableConfigDiscovery",
    "refreshCustomInstructions",
    "skipEmbeddingRetrieval",
    "embeddingCacheStorage",
    "organizationCustomInstructions",
    "enableOnDemandInstructionDiscovery",
    "enableFileHooks",
    "enableHostGitOperations",
    "enableSessionStore",
    "enableSkills",
    "agentDirectories",
    "hookDirectories",
    "disabledMcpServers",
    "sandboxConfig",
    "gitHubToken",
    "cloud",
    "featureFlags",
    "expAssignments",
    "enableManagedSettings",
    "excludedManagedSettings",
    "enforceManagedModelDefaults",
    "interactiveUser",
    "permissionMode",
    "managedSettings",
];

/// The `session.create` / `session.resume` params for a config, in the SDK's
/// field order. Handlers never reach the wire, only whether CoC has them.
pub fn session_params(args: &Js) -> Js {
    let config = args.prop("config");
    let same = |key: &'static str| (key, config.prop(key));
    let mut params = vec![
        ("sessionId", args.prop("sessionId")),
        same("model"),
        same("reasoningEffort"),
        same("contextTier"),
        same("systemMessage"),
        same("availableTools"),
        same("excludedTools"),
        ("requestPermission", args.prop("requestPermission")),
        ("requestUserInput", args.prop("requestUserInput")),
        ("requestElicitation", Js::Bool(false)),
        ("requestExitPlanMode", Js::Bool(false)),
        ("requestAutoModeSwitch", Js::Bool(false)),
        ("hooks", Js::Bool(false)),
        same("workingDirectory"),
        same("streaming"),
        ("includeSubAgentStreamingEvents", Js::Bool(true)),
        ("mcpServers", wire_mcp_servers(&config.prop("mcpServers"))),
        ("envValueMode", Js::str("direct")),
        same("skillDirectories"),
        same("pluginDirectories"),
        same("instructionDirectories"),
        same("disabledSkills"),
        same("infiniteSessions"),
        // Fields the SDK renames on the wire.
        ("configDir", config.prop("configDirectory")),
    ];
    if config.prop("enableMcpApps").truthy() {
        params.push(("requestMcpApps", Js::Bool(true)));
    }
    params.extend(SAME_NAME_KEYS.into_iter().map(same));
    Js::obj(params)
}

/// `workingDirectory` goes on the wire as `cwd`.
fn wire_mcp_servers(servers: &Js) -> Js {
    if !servers.truthy() {
        return Js::Undef;
    }
    let wire = |(name, mut server): (String, Js)| {
        if let Some(cwd) = server.get("workingDirectory").cloned() {
            server.remove("workingDirectory");
            server.set("cwd", cwd);
        }
        (name, server)
    };
    Js::Obj(servers.spread_entries().into_iter().map(wire).collect())
}

/// The listed models; one without capabilities gets empty `supports` and a 0
/// context window, like the SDK gives it.
pub fn models(answer: &Js) -> Js {
    let mut models = list(&answer.prop("models"));
    for model in &mut models {
        let mut capabilities = or(model.prop("capabilities"), Js::Obj(vec![]));
        let supports = or(capabilities.prop("supports"), Js::Obj(vec![]));
        let mut limits = or(capabilities.prop("limits"), Js::Obj(vec![]));
        let window = or(limits.prop("max_context_window_tokens"), Js::Num(0.0));
        limits.set("max_context_window_tokens", window);
        capabilities.set("supports", supports);
        capabilities.set("limits", limits);
        model.set("capabilities", capabilities);
    }
    Js::Arr(models)
}

/// `value ?? fallback`.
fn or(value: Js, fallback: Js) -> Js {
    if value.is_nullish() {
        fallback
    } else {
        value
    }
}

/// The agent's todos, from the rows of its session database. Rows with
/// neither a title nor a description are left out.
pub fn todos(rows: &Js) -> Js {
    let todo = |row: Js| {
        let field = |key: &str| row.prop(key);
        let (id, title) = (field("id"), field("title"));
        let (description, status) = (field("description"), field("status"));
        if trimmed(&title).is_empty() && trimmed(&description).is_empty() {
            return None;
        }
        let mut todo = Vec::new();
        if text(&id).is_some() {
            todo.push(("id", id));
        }
        todo.push(("title", Js::str(text(&title).unwrap_or_default())));
        if text(&description).is_some() {
            todo.push(("description", description));
        }
        todo.push(("status", Js::str(text(&status).unwrap_or("pending"))));
        Some(Js::obj(todo))
    };
    Js::Arr(list(rows).into_iter().filter_map(todo).collect())
}

/// The shells still running in a session's task list, those with a PID.
pub fn running_shells(tasks: &Js) -> Js {
    let shell = |task: Js| {
        let (id, pid) = (task.prop("id"), task.prop("pid"));
        let running = text(&task.prop("type")) == Some("shell")
            && text(&task.prop("status")) == Some("running")
            && text(&id).is_some()
            && matches!(pid, Js::Num(pid) if pid.fract() == 0.0 && pid > 0.0);
        if !running {
            return None;
        }
        let mut shell = vec![("id", id), ("type", Js::str("shell")), ("pid", pid)];
        let (description, command) = (task.prop("description"), task.prop("command"));
        let described = [trimmed(&description), trimmed(&command)];
        if let Some(description) = described.into_iter().find(|text| !text.is_empty()) {
            shell.push(("description", Js::str(description)));
        }
        Some(Js::obj(shell))
    };
    Js::Arr(list(tasks).into_iter().filter_map(shell).collect())
}

/// CoC's result of a `history.compact` answer.
pub fn compact_result(answer: &Js) -> Js {
    let mut result = vec![
        ("success", or(answer.prop("success"), Js::Bool(false))),
        ("tokensRemoved", or(answer.prop("tokensRemoved"), Js::Num(0.0))),
        ("messagesRemoved", or(answer.prop("messagesRemoved"), Js::Num(0.0))),
        ("summaryContent", answer.prop("summaryContent")),
    ];
    let window = answer.prop("contextWindow").stringify().and_then(|window| Json::parse(&window));
    let usage = compact_context_usage(window.as_ref()).and_then(|u| Js::parse(&u.stringify()));
    if let Some(usage) = usage {
        result.push(("contextUsage", usage));
    }
    Js::obj(result)
}
