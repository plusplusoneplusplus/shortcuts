//! How coc starts the Claude Code CLI and reads a compaction: the flags,
//! environment and `initialize` fields of the pinned Claude Agent SDK.

use super::{list, text, trimmed};
use crate::ralph::json::Js;
use crate::schedules::js_trim;

/// `--name value`, or `--name=value` when the value would read as a flag.
fn push_pair(args: &mut Vec<String>, name: &str, value: String) {
    if value.len() > 1 && value.starts_with('-') {
        args.push(format!("{name}={value}"));
    } else {
        args.extend([name.to_owned(), value]);
    }
}

/// The CLI flags for a query's `options`, in the SDK's order (the connection
/// adds the stream-json flags). `canUseTool` is whether there is a callback.
pub fn args(options: &Js) -> Result<Js, String> {
    let mut args: Vec<String> = Vec::new();
    let set = |key: &str| Some(options.prop(key)).filter(Js::truthy);
    let flag = |name: &str, value: &Js| format!("{name}={}", value.js_string());
    let named = |args: &mut Vec<String>, key: &str, name: &str| {
        args.extend(set(key).map(|value| flag(name, &value)));
    };
    let tools = |args: &mut Vec<String>, key: &str, name: &str| {
        let value = options.prop(key);
        if !list(&value).is_empty() {
            args.push(format!("{name}={}", value.js_string()));
        }
    };
    let switch = |args: &mut Vec<String>, key: &str, name: &str| {
        args.extend(set(key).map(|_| name.to_owned()));
    };

    named(&mut args, "effort", "--effort");
    named(&mut args, "model", "--model");
    switch(&mut args, "canUseTool", "--permission-prompt-tool=stdio");
    named(&mut args, "resume", "--resume");
    if let Some(offered) = set("tools") {
        args.extend(["--tools".to_owned(), offered.js_string()]);
    }
    tools(&mut args, "allowedTools", "--allowedTools");
    tools(&mut args, "disallowedTools", "--disallowedTools");
    let servers = options.prop("mcpServers");
    if !servers.spread_entries().is_empty() {
        push_pair(&mut args, "--mcp-config", Js::obj(vec![("mcpServers", servers)]).to_json());
    }
    if set("safeMode").is_some() {
        args.extend(["--safe-mode".to_owned(), "--strict-mcp-config".to_owned()]);
    }
    if options.prop("persistSession") == Js::Bool(false) {
        args.push("--no-session-persistence".to_owned());
    }
    let sources = options.prop("settingSources");
    if !matches!(sources, Js::Undef) {
        args.push(format!("--setting-sources={}", sources.js_string()));
    }
    named(&mut args, "permissionMode", "--permission-mode");
    switch(&mut args, "allowDangerouslySkipPermissions", "--allow-dangerously-skip-permissions");
    switch(&mut args, "includePartialMessages", "--include-partial-messages");
    args.extend(list(&options.prop("additionalDirectories")).iter().map(|d| flag("--add-dir", d)));
    for plugin in list(&options.prop("plugins")) {
        let kind = plugin.prop("type");
        if text(&kind) != Some("local") {
            return Err(format!("Unsupported plugin type: {}", kind.js_string()));
        }
        args.push(flag("--plugin-dir", &plugin.prop("path")));
    }
    switch(&mut args, "forkSession", "--fork-session");
    named(&mut args, "resumeSessionAt", "--resume-session-at");
    named(&mut args, "sessionId", "--session-id");
    let settings = with_sandbox(options.prop("settings"), &options.prop("sandbox"));
    if settings.truthy() {
        push_pair(&mut args, "--settings", settings.to_json());
    }
    Ok(Js::Arr(args.into_iter().map(Js::Str).collect()))
}

/// The settings with the sandbox option folded in, like the SDK does: a
/// sandbox that is on must not silently run without one.
fn with_sandbox(settings: Js, sandbox: &Js) -> Js {
    if !sandbox.truthy() {
        return settings;
    }
    let mut merged = Js::Obj(settings.prop("sandbox").spread_entries());
    for (key, value) in sandbox.spread_entries() {
        merged.set(&key, value);
    }
    if sandbox.prop("enabled") == Js::Bool(true)
        && matches!(merged.prop("failIfUnavailable"), Js::Undef)
    {
        merged.set("failIfUnavailable", Js::Bool(true));
    }
    let mut settings = Js::Obj(settings.spread_entries());
    settings.set("sandbox", merged);
    settings
}

/// The CLI's environment: `env` plus the markers of the SDK's `sdkVersion`.
pub fn env(env: &Js, sdk_version: &Js) -> Js {
    let mut env = Js::Obj(env.spread_entries());
    let markers = [
        ("CLAUDE_CODE_ENTRYPOINT", Js::str("sdk-ts")),
        ("CLAUDE_AGENT_SDK_VERSION", sdk_version.clone()),
    ];
    for (key, value) in markers {
        if !env.prop(key).truthy() {
            env.set(key, value);
        }
    }
    const READS_STATE: &str = "CLAUDE_CODE_SDK_READS_SESSION_STATE";
    if !env.spread_entries().iter().any(|(key, _)| key.to_uppercase() == READS_STATE) {
        env.set(READS_STATE, Js::str("1"));
    }
    env.remove("NODE_OPTIONS");
    let debug = env.prop("DEBUG_CLAUDE_AGENT_SDK");
    if ["1", "true", "yes", "on"].contains(&trimmed(&debug).to_lowercase().as_str()) {
        env.set("DEBUG", Js::str("1"));
    } else {
        env.remove("DEBUG");
    }
    env
}

/// `systemPrompt` as `initialize` takes it: a text or blocks replace Claude
/// Code's prompt, a preset keeps it with `append` added, nothing empties it.
pub fn system_prompt(prompt: &Js) -> Js {
    match prompt {
        Js::Undef => Js::obj(vec![("systemPrompt", Js::Arr(vec![Js::str("")]))]),
        Js::Str(_) => Js::obj(vec![("systemPrompt", Js::Arr(vec![prompt.clone()]))]),
        Js::Arr(_) => Js::obj(vec![("systemPrompt", prompt.clone())]),
        preset => match preset.prop("append") {
            Js::Undef => Js::obj(vec![]),
            append => Js::obj(vec![("appendSystemPrompt", append)]),
        },
    }
}

/// The CLI's npm packages for a platform, preferred first.
pub fn binary_packages(args: &Js) -> Js {
    let (platform, arch) = (args.prop("platform"), args.prop("arch"));
    let platform = text(&platform).unwrap_or_default();
    let name = |platform: &str, suffix: &str| {
        Js::Str(format!("@anthropic-ai/claude-agent-sdk-{platform}-{}{suffix}", arch.js_string()))
    };
    Js::Arr(match platform {
        "android" => vec![name("linux", "-android")],
        "linux" if args.prop("preferMusl").truthy() => {
            vec![name("linux", "-musl"), name("linux", "")]
        }
        "linux" => vec![name("linux", ""), name("linux", "-musl")],
        other => vec![name(other, "")],
    })
}

/// A time limit in ms: the environment's override `raw` when it is a positive
/// number, else `default`, and no longer than the caller's `requested` budget.
pub fn limit_ms(args: &Js) -> Js {
    let positive = |n: f64| n.is_finite() && n > 0.0;
    let raw = args.prop("raw");
    let limit = text(&raw)
        .filter(|raw| !js_trim(raw).is_empty())
        .map(|_| raw.to_number())
        .filter(|n| positive(*n))
        .unwrap_or_else(|| args.prop("default").to_number());
    Js::Num(match args.prop("requested") {
        Js::Num(requested) if positive(requested) => requested.min(limit),
        _ => limit,
    })
}

/// Whether the CLI's commands include the native `/compact`.
pub fn can_compact(commands: &Js) -> bool {
    let compact = |name: &Js| text(name) == Some("compact");
    list(commands).iter().any(|command| {
        compact(&command.prop("name")) || list(&command.prop("aliases")).iter().any(compact)
    })
}

/// The text of a `user` message; empty when it has none.
pub fn user_text(message: &Js) -> Js {
    let content = message.prop("message").prop("content");
    if let Some(text) = text(&content) {
        return Js::str(js_trim(text));
    }
    let joined: String = list(&content)
        .iter()
        .filter(|block| text(&block.prop("type")) == Some("text"))
        .filter_map(|block| text(&block.prop("text")).map(str::to_owned))
        .collect();
    Js::str(js_trim(&joined))
}

/// The result of a `/compact` run. Only a manual `boundary` means it ran:
/// without one there was nothing to compact. `summary` is the hook's, or the
/// first user message's after the boundary; `usage` is the CLI's own reading,
/// with the boundary's count as its stand-in.
pub fn compact_result(args: &Js) -> Js {
    let boundary = args.prop("boundary");
    if text(&boundary.prop("trigger")) != Some("manual") {
        return Js::obj(vec![
            ("success", Js::Bool(false)),
            ("tokensRemoved", Js::Num(0.0)),
            ("messagesRemoved", Js::Num(0.0)),
        ]);
    }
    let tokens = |key: &str| match boundary.prop(key) {
        value if value.is_nullish() => 0.0,
        value => value.to_number(),
    };
    let (pre, post) = (tokens("pre_tokens"), tokens("post_tokens"));
    let mut result = vec![
        ("success", Js::Bool(true)),
        ("tokensRemoved", Js::Num((pre - post).max(0.0))),
        // The stream reports only how many messages were kept.
        ("messagesRemoved", Js::Num(0.0)),
    ];
    if args.prop("summary").truthy() {
        result.push(("summaryContent", args.prop("summary")));
    }
    if args.prop("usage").truthy() {
        result.push(("contextUsage", args.prop("usage")));
    } else if post > 0.0 {
        result.push(("contextUsage", Js::obj(vec![("currentTokens", Js::Num(post))])));
    }
    Js::obj(result)
}
