//! A queued chat turn as a [`Request`]: the CLI's flags, environment, MCP
//! servers, plugins and message, as `sendTurn` of coc's
//! `agents/claude-sdk-service.ts` makes them for a turn Node prepares. The
//! rules are core's `claude::options` and `agent_rules`.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use base64::prelude::{Engine, BASE64_STANDARD};
use coc_native_core::agent_rules;
use coc_native_core::claude::fork_store::ForkStore;
use coc_native_core::claude::options::{
    plan_session, SessionInput, SessionPlan, SystemPrompt, COC_LLM_TOOLS_MCP_SERVER_NAME,
};
use coc_native_core::claude::{ClaudeSpawnOptions, STREAM_JSON_ARGS};
use coc_native_core::image_file::{evaluate_claude_image_file, ClaudeImageEvaluation};
use coc_native_core::ralph::json::Js;
use coc_native_core::skills::effective::{
    find_effective_skills_folder, without_shadowed_plugin_skills,
};
use serde::Deserialize;
use serde_json::{json, Map, Value};

use super::{LiveRequest, Request};
use crate::agent_catalog::Launch;
use crate::chat_turns::{Compaction, Prepared};
use crate::one_shot::{Question, TEXT_ONLY_INSTRUCTIONS};
use crate::own_answers::temp_dir;
use crate::turn_writes::Reply;
use crate::wsl_agent::{host_folder, Launch as Launched, WslAgent};

const CONTEXT_USAGE_TIMEOUT_MS: f64 = 5_000.0;
const BACKGROUND_DRAIN_TIMEOUT_MS: f64 = 60.0 * 60_000.0;
/// CoC's tools answer in their own time (`ask_user` waits for the user).
const COC_TOOLS_TIMEOUT_MS: u32 = i32::MAX as u32;
/// How many pinned chats keep their CLI open.
const PINNED_WARM_MAX: usize = 8;
/// The hook a turn's CLI calls ([`super::turn`] answers it).
const AFTER_TOOL: &str = "PostToolUse";

/// Node's answer to `claude-cli` (coc's `server/executors/front-turns.ts`):
/// the CLI it installed, and the settings that go with it.
#[derive(Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub(super) struct Cli {
    /// Why Claude can't run, for the user.
    pub error: Option<String>,
    pub command: String,
    pub sdk_version: String,
    /// The `claude.baseUrl` setting; empty for none.
    pub base_url: String,
    /// CoC's folder, which holds the forks still to be written.
    pub coc_home: String,
}

/// This computer, as the CLI will find it.
pub(super) struct Host {
    env: Map<String, Value>,
    home: PathBuf,
    temp: PathBuf,
}

impl Host {
    pub fn this() -> Self {
        let text = |value: std::ffi::OsString| value.into_string().ok();
        let env = std::env::vars_os();
        Self {
            env: env.filter_map(|(key, value)| Some((text(key)?, text(value)?.into()))).collect(),
            home: std::env::home_dir().unwrap_or_default(),
            temp: temp_dir().into(),
        }
    }

    /// Put `env` into the environment that the CLI gets.
    pub fn add(&mut self, env: Vec<(String, String)>) {
        self.env.extend(env.into_iter().map(|(name, value)| (name, value.into())));
    }

    fn var(&self, name: &str) -> Option<&str> {
        self.env.get(name).and_then(Value::as_str).filter(|value| !value.is_empty())
    }

    /// Claude Code's settings folder.
    fn claude_config(&self) -> PathBuf {
        self.var("CLAUDE_CONFIG_DIR").map_or_else(|| self.home.join(".claude"), PathBuf::from)
    }

    fn limit(&self, variable: &str, default: f64, requested: f64) -> Result<Duration, String> {
        let args = json!({ "raw": self.var(variable), "default": default, "requested": requested });
        let limit = rule("claude.limitMs", args)?;
        Ok(Duration::from_millis(limit.as_f64().unwrap_or(default) as u64))
    }

    fn drain_cap(&self, requested: f64) -> Result<Duration, String> {
        let variable = "COC_CLAUDE_BACKGROUND_DRAIN_TIMEOUT_MS";
        self.limit(variable, BACKGROUND_DRAIN_TIMEOUT_MS, requested)
    }

    fn context_usage_timeout(&self) -> Result<Duration, String> {
        self.limit("COC_CLAUDE_CONTEXT_USAGE_TIMEOUT_MS", CONTEXT_USAGE_TIMEOUT_MS, 0.0)
    }

    /// How many pinned chats may keep their CLI open.
    fn pinned_max(&self) -> usize {
        self.var("COC_PINNED_WARM_MAX")
            .and_then(|raw| raw.trim().parse::<f64>().ok())
            .filter(|max| max.is_finite() && *max >= 0.0)
            .map_or(PINNED_WARM_MAX, |max| max as usize)
    }
}

/// A turn ready to run.
pub(super) struct Ready {
    pub request: Request,
    /// The model it runs on; `None` for the CLI's own default.
    pub model: Option<String>,
}

/// The message content: the text, with the images among `attachments`.
pub(super) fn content(text: &str, attachments: &[Value]) -> Value {
    let mut images = Vec::new();
    for attachment in attachments.iter().filter(|a| a["type"] == "file") {
        let Some(path) = attachment["path"].as_str() else { continue };
        match evaluate_claude_image_file(path) {
            Some(ClaudeImageEvaluation::Image { media_type, data, .. }) => images.push(json!({
                "type": "image",
                "source": {
                    "type": "base64",
                    "media_type": media_type.as_str(),
                    "data": BASE64_STANDARD.encode(data),
                },
            })),
            Some(ClaudeImageEvaluation::Skip(skip)) => eprintln!(
                "[coc-server] an attached image was not sent to Claude: {} ({})",
                skip.reason.as_str(),
                skip.extension
            ),
            None => {}
        }
    }
    if images.is_empty() {
        return json!(text);
    }
    if !text.is_empty() {
        images.insert(0, json!({ "type": "text", "text": text }));
    }
    Value::Array(images)
}

fn rule(op: &str, args: Value) -> Result<Value, String> {
    let answer = agent_rules::run(op, &Js::from_value(&args))?;
    Ok(serde_json::from_str(&answer.to_json()).unwrap_or(Value::Null))
}

fn is_this_machine(url: &str) -> bool {
    let host = url.split_once("://").map_or(url, |(_, rest)| rest);
    ["localhost", "127.0.0.1", "[::1]"].iter().any(|name| {
        host.strip_prefix(name).is_some_and(|rest| rest.is_empty() || rest.starts_with([':', '/']))
    })
}

/// coc's `claudeProcessEnv`: `env` pointed at the configured proxy, with the
/// chat's own variables on top; a chat that names its own proxy keeps it. The
/// user's sign-in goes to a proxy on this machine only: a remote one gets a
/// placeholder.
fn process_env(
    mut env: Map<String, Value>,
    chat: Option<&Map<String, Value>>,
    base_url: &str,
) -> Map<String, Value> {
    const BASE_URL: &str = "ANTHROPIC_BASE_URL";
    let set = |vars: &Map<String, Value>, key: &str| {
        vars.get(key).and_then(Value::as_str).is_some_and(|value| !value.is_empty())
    };
    let own_proxy = chat.is_some_and(|chat| set(chat, BASE_URL));
    env.extend(chat.into_iter().flatten().map(|(key, value)| (key.clone(), value.clone())));
    if base_url.is_empty() || own_proxy {
        return env;
    }
    env.insert(BASE_URL.into(), base_url.into());
    let signed_in = ["ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_API_KEY"].iter().any(|key| set(&env, key));
    if !is_this_machine(base_url) && !signed_in {
        env.insert("ANTHROPIC_AUTH_TOKEN".into(), "coc".into());
    }
    env
}

/// What the configured proxy changes in this process's environment for the CLI.
pub(crate) fn proxy_env(base_url: &str) -> HashMap<String, String> {
    let own = Host::this().env;
    let changed = process_env(own.clone(), None, base_url).into_iter();
    let changed = changed.filter(|(key, value)| own.get(key) != Some(value));
    changed.filter_map(|(key, value)| Some((key, value.as_str()?.to_owned()))).collect()
}

/// coc's `claudeNativePluginIds`: every plugin Claude Code would load on its
/// own in `folder`.
fn native_plugins(config: &Path, folder: &Path) -> Vec<String> {
    let ids = |file: PathBuf, key: &str| -> Vec<String> {
        let read = std::fs::read(file).ok();
        let value: Value =
            read.and_then(|text| serde_json::from_slice(&text).ok()).unwrap_or_default();
        value[key].as_object().map(|ids| ids.keys().cloned().collect()).unwrap_or_default()
    };
    let mut all = ids(config.join("plugins/installed_plugins.json"), "plugins");
    all.extend(ids(config.join("settings.json"), "enabledPlugins"));
    for name in ["settings.json", "settings.local.json"] {
        all.extend(ids(folder.join(".claude").join(name), "enabledPlugins"));
    }
    all.sort();
    all.dedup();
    all
}

/// coc's `buildClaudePluginOptions`: the chat's plugins and no others, plus
/// the plugin its staged skills come in.
fn add_plugins(
    options: &mut Map<String, Value>,
    turn: &Prepared,
    config: &Path,
) -> Result<(), String> {
    let local = |dirs: Vec<String>| -> Value {
        dirs.iter().map(|dir| json!({ "type": "local", "path": dir })).collect()
    };
    let staged = find_effective_skills_folder(&turn.prompt.skill_directories);
    let skills = staged.as_ref().and_then(|folder| folder.claude_plugin.clone());
    let Some(chosen) = &turn.settings.plugin_directories else {
        if let Some(skills) = skills {
            options.insert("plugins".into(), local(vec![skills]));
        }
        return Ok(());
    };
    let mut dirs = match &staged {
        Some(folder) => without_shadowed_plugin_skills(chosen, folder)?,
        None => chosen.clone(),
    };
    dirs.extend(skills);
    options.insert("plugins".into(), local(dirs));
    let off: Map<String, Value> =
        native_plugins(config, Path::new(&turn.settings.working_directory))
            .into_iter()
            .map(|id| (id, false.into()))
            .collect();
    let mut settings = json!({ "syncClaudeAiPlugins": false });
    if !off.is_empty() {
        settings["enabledPlugins"] = Value::Object(off);
    }
    options.insert("settings".into(), settings);
    Ok(())
}

fn plan(turn: &Prepared, host: &Host, wsl: Option<&WslAgent>) -> SessionPlan {
    let (settings, prompt) = (&turn.settings, &turn.prompt);
    let message = match wsl {
        Some(wsl) => Some(wsl.with_note(prompt.system_message.as_ref())),
        None => prompt.system_message.clone(),
    };
    let system =
        |key: &str| message.as_ref().and_then(|message| message[key].as_str()).map(str::to_owned);
    // As the CLI opens them.
    let path = |path: &str| wsl.map_or_else(|| path.to_owned(), |wsl| wsl.path(path));
    let paths = |paths: &[String]| paths.iter().map(|dir| path(dir)).collect();
    plan_session(&SessionInput {
        model: settings.model.clone(),
        reasoning_effort: settings.reasoning_effort.clone(),
        mode: Some(settings.mode.clone()),
        working_directory: Some(path(&settings.working_directory)),
        additional_directories: paths(&settings.additional_directories),
        read_only_directories: paths(&settings.read_only_directories),
        excluded_tools: prompt.excluded_tools.clone(),
        tool_names: turn.tools.as_ref().map(|tools| tools.names.clone()).unwrap_or_default(),
        system_message: system("content"),
        system_message_mode: system("mode"),
        dangerous_command_guard: settings.guard_commands,
        home_dir: path(&host.home.to_string_lossy()),
        temp_dir: match wsl {
            Some(_) => "/tmp".to_owned(),
            None => host.temp.to_string_lossy().into_owned(),
        },
        platform: if wsl.is_some() { "linux".to_owned() } else { platform() },
    })
}

/// `process.platform`.
fn platform() -> String {
    match std::env::consts::OS {
        "macos" => "darwin",
        "windows" => "win32",
        other => other,
    }
    .to_owned()
}

/// How the CLI starts with `options` in a folder, on this computer or in WSL, after its `command` (whose own arguments
/// come first), and its `initialize` request, with the hook the CLI calls here.
fn start(
    (command, own): (&str, &[String]),
    mut options: Map<String, Value>,
    env: Map<String, Value>,
    sdk_version: &str,
    system_prompt: Option<&SystemPrompt>,
    (folder, wsl): (Option<&str>, Option<&WslAgent>),
    hook: Option<&str>,
) -> Result<(ClaudeSpawnOptions, String), String> {
    if let Some(wsl) = wsl {
        for key in ["additionalDirectories", "plugins", "settings"] {
            if let Some(value) = options.get_mut(key) {
                *value = wsl.to_linux(value);
            }
        }
        if let Some(servers) = options.get_mut("mcpServers") {
            *servers = wsl.mcp_servers(servers)?;
        }
    }
    let args = rule("claude.cliArgs", Value::Object(options))?;
    let args: Vec<String> = serde_json::from_value(args).map_err(|error| error.to_string())?;
    let stream = STREAM_JSON_ARGS.iter().map(|arg| (*arg).to_owned());
    let env = rule("claude.cliEnv", json!({ "env": env, "sdkVersion": sdk_version }))?;
    let env = env.as_object().into_iter().flatten();
    let env = env.filter_map(|(key, value)| Some((key.clone(), value.as_str()?.to_owned())));
    let env: Vec<(String, String)> = env.collect();
    let args: Vec<String> = own.iter().cloned().chain(args).chain(stream).collect();
    let launch = match wsl {
        Some(wsl) => {
            let launch = wsl.launch(&args, env.iter().map(|(name, value)| (name, value)))?;
            let Launched { command, args, env } = launch;
            ClaudeSpawnOptions { command, args, cwd: None, env: Some(env) }
        }
        None => {
            let folder = folder.filter(|folder| !folder.is_empty());
            let cwd = folder.map(host_folder).transpose()?;
            ClaudeSpawnOptions { command: command.to_owned(), args, cwd, env: Some(env) }
        }
    };

    let system_prompt = match system_prompt {
        None => Js::Undef,
        Some(SystemPrompt::Replace(text)) => Js::str(text),
        Some(SystemPrompt::Append(text)) => Js::obj(vec![("append", Js::str(text))]),
    };
    let fields =
        agent_rules::run("claude.systemPrompt", &Js::obj(vec![("prompt", system_prompt)]))?;
    let mut initialize: Value =
        serde_json::from_str(&fields.to_json()).map_err(|error| error.to_string())?;
    initialize["hooks"] =
        hook.map_or_else(|| json!({}), |hook| json!({ hook: [{ "hookCallbackIds": ["hook_0"] }] }));
    Ok((launch, initialize.to_string()))
}

/// Who said how the CLI starts for a question.
pub(super) enum Asker<'a> {
    Catalog(&'a Launch),
    Turns(&'a Cli),
}

/// One question outside any chat: a new session, without CoC's tools and MCP
/// servers.
pub(super) fn question(asker: &Asker<'_>, asked: &Question) -> Result<Request, String> {
    let host = Host::this();
    let text_only = asked.text_only.then_some(TEXT_ONLY_INSTRUCTIONS);
    let instructions = text_only.or(asked.instructions.as_deref());
    let plan = plan_session(&SessionInput {
        model: asked.model.clone(),
        reasoning_effort: asked.effort.clone(),
        mode: asked.mode.map(str::to_owned),
        system_message: instructions.map(str::to_owned),
        system_message_mode: Some("replace".to_owned()),
        home_dir: host.home.to_string_lossy().into_owned(),
        temp_dir: host.temp.to_string_lossy().into_owned(),
        platform: platform(),
        working_directory: asked.folder.clone(),
        ..SessionInput::default()
    });
    let session_id = uuid::Uuid::new_v4().to_string();
    let mut options = json!({
        "sessionId": session_id,
        "allowedTools": if asked.only_reads { Vec::new() } else { plan.ask_mode_allowed_tools },
        "disallowedTools": plan.disallowed_tools,
        "additionalDirectories": plan.additional_directories,
        "model": plan.model,
        "effort": plan.effort,
        "tools": match instructions {
            Some(_) => json!([]),
            None if asked.only_reads => json!(["Read", "Grep", "Glob"]),
            None => Value::Null,
        },
        "safeMode": asked.only_reads,
        "includePartialMessages": true,
        // It then refuses what it would have to ask for: files elsewhere.
        "permissionMode": if asked.only_reads { "dontAsk" } else { plan.permission_mode },
        "allowDangerouslySkipPermissions": plan.allow_dangerously_skip_permissions,
    });
    if asked.text_only {
        for key in ["allowedTools", "additionalDirectories"] {
            options[key] = json!([]);
        }
        options["permissionMode"] = "default".into();
        options["safeMode"] = true.into();
        options["persistSession"] = false.into();
    }
    let options = options.as_object().cloned().unwrap_or_default();
    let (command, mut env, sdk_version) = match asker {
        Asker::Catalog(launch) => {
            let env = launch.env().into_iter().map(|(key, value)| (key, value.into())).collect();
            ((launch.command.as_str(), &launch.args[..]), env, &launch.sdk_version)
        }
        Asker::Turns(cli) => {
            let env = process_env(host.env.clone(), asked.environment.as_ref(), &cli.base_url);
            ((cli.command.as_str(), &[][..]), env, &cli.sdk_version)
        }
    };
    let temp = host.temp.to_string_lossy();
    let mut folder = asked.folder.as_deref();
    if asked.text_only {
        folder = Some(&temp);
        env.insert("CLAUDE_CODE_DISABLE_THINKING".into(), "1".into());
        // Claude Code otherwise spends a second request on a title of its own.
        env.insert("CLAUDE_CODE_DISABLE_TERMINAL_TITLE".into(), "1".into());
    }
    let (launch, initialize) = start(
        command,
        options,
        env,
        sdk_version,
        plan.system_prompt.as_ref(),
        (folder, None),
        (!asked.text_only).then_some(AFTER_TOOL),
    )?;
    Ok(Request {
        launch,
        wsl: None,
        initialize: Some(initialize),
        bidirectional: true,
        content: json!(asked.prompt),
        session_id,
        permissions: false,
        inventory: false,
        usage: false,
        text_only: asked.text_only,
        idle_timeout_ms: 0.0,
        drain_cap: host.drain_cap(asked.limit.as_millis() as f64)?,
        context_usage_timeout: host.context_usage_timeout()?,
        live: None,
        reply: None,
    })
}

/// What has the CLI go on with session `id`, or with the fork of it that is
/// still to be written.
fn resume(id: &str, cli: &Cli, config: &Path) -> Map<String, Value> {
    let resume = ForkStore::new(&cli.coc_home, config).resume_options(id);
    let mut options = Map::from_iter([("resume".to_owned(), resume.resume.into())]);
    if resume.fork_session {
        options.insert("forkSession".into(), true.into());
        options.insert("resumeSessionAt".into(), json!(resume.resume_session_at));
        options.insert("sessionId".into(), json!(resume.session_id));
    }
    options
}

/// Have the next turn write a fork of `session` that ends before the message
/// `event`; the fork's id. The session itself stays. Reads files: not for an
/// async thread.
pub(super) fn rewind(session: &str, event: &str, cli: &Cli, host: &Host) -> Result<String, String> {
    let forks = ForkStore::new(&cli.coc_home, host.claude_config());
    forks.record(forks.plan_rewind(session, event)?.fork)
}

/// A CLI that shortens a session's history.
pub(super) struct Compact {
    pub launch: ClaudeSpawnOptions,
    pub initialize: String,
    pub context_usage_timeout: Duration,
}

/// The CLI for a compaction, which calls the `PostCompact` hook with the
/// summary. Reads files: not for an async thread.
pub(super) fn compact(
    asked: &Compaction,
    cli: &Cli,
    host: &Host,
    wsl: Option<&WslAgent>,
) -> Result<Compact, String> {
    let (launch, initialize) = start(
        (&cli.command, &[]),
        resume(&asked.session_id, cli, &host.claude_config()),
        process_env(host.env.clone(), None, &cli.base_url),
        &cli.sdk_version,
        None,
        // The CLI finds the session by the folder it is in.
        (Some(&asked.working_directory), wsl),
        Some("PostCompact"),
    )?;
    Ok(Compact { launch, initialize, context_usage_timeout: host.context_usage_timeout()? })
}

/// The turn's CLI run. Reads files: not for an async thread.
pub(super) fn ready(
    turn: &Prepared,
    cli: &Cli,
    host: &Host,
    wsl: Option<Arc<WslAgent>>,
    reply: Option<Reply>,
) -> Result<Ready, String> {
    let settings = &turn.settings;
    let plan = plan(turn, host, wsl.as_deref());
    let config = host.claude_config();
    let mut options = Map::new();
    let new_session = uuid::Uuid::new_v4().to_string();
    let session_id = match &settings.session_id {
        Some(id) => {
            options.extend(resume(id, cli, &config));
            id.clone()
        }
        None => {
            options.insert("sessionId".into(), new_session.clone().into());
            new_session
        }
    };
    let mut set = |key: &str, value: Value| {
        options.insert(key.to_owned(), value);
    };

    let servers = settings.mcp_servers.clone().unwrap_or_default();
    let mut servers = rule("claude.mcpServers", json!({ "servers": servers }))?;
    let mut allowed = Vec::new();
    if let Some(tools) = turn.tools.as_ref().filter(|tools| !tools.names.is_empty()) {
        servers[COC_LLM_TOOLS_MCP_SERVER_NAME] = json!({
            "type": "http",
            "url": tools.url,
            "headers": { "Authorization": format!("Bearer {}", tools.token) },
            "alwaysLoad": true,
            "timeout": COC_TOOLS_TIMEOUT_MS,
        });
        let bridged = |name: &String| format!("mcp__{COC_LLM_TOOLS_MCP_SERVER_NAME}__{name}");
        allowed.extend(tools.names.iter().map(bridged));
    }
    allowed.extend(plan.ask_mode_allowed_tools.iter().cloned());
    allowed.extend(plan.read_only_allow_rules.iter().cloned());
    let disallowed = [&plan.disallowed_tools[..], &plan.read_only_deny_rules].concat();
    set("mcpServers", servers);
    set("allowedTools", allowed.into());
    set("disallowedTools", disallowed.into());
    set("additionalDirectories", plan.additional_directories.clone().into());
    if let Some(sandbox) = &plan.sandbox {
        set(
            "sandbox",
            json!({
                "enabled": true,
                "failIfUnavailable": true,
                "allowUnsandboxedCommands": false,
                "filesystem": { "allowWrite": sandbox.allow_write, "denyWrite": sandbox.deny_write },
            }),
        );
    }
    set("model", json!(plan.model));
    set("effort", json!(plan.effort));
    set("canUseTool", plan.guards_ask_mode_shell.into());
    set("includePartialMessages", true.into());
    set("permissionMode", plan.permission_mode.into());
    set("allowDangerouslySkipPermissions", plan.allow_dangerously_skip_permissions.into());
    add_plugins(&mut options, turn, &config)?;

    let env = process_env(host.env.clone(), settings.environment_variables.as_ref(), &cli.base_url);
    let (launch, initialize) = start(
        (&cli.command, &[]),
        options.clone(),
        env,
        &cli.sdk_version,
        plan.system_prompt.as_ref(),
        (Some(&settings.working_directory), wsl.as_deref()),
        Some(AFTER_TOOL),
    )?;

    // A pinned chat's CLI goes on only with everything it was started with but
    // the session it resumes. The tools' address and token are part of that: a
    // CLI that holds old ones could not call them.
    for key in ["resume", "forkSession", "resumeSessionAt", "sessionId"] {
        options.remove(key);
    }
    let pinned = settings.keep_warm && settings.pin_warm;
    let live = Some(host.pinned_max()).filter(|max| pinned && *max > 0).map(|max| LiveRequest {
        key: turn.ask.turn.process_id.clone(),
        fingerprint: json!([
            options,
            initialize,
            settings.working_directory,
            settings.environment_variables,
            cli.base_url,
            cli.command,
        ])
        .to_string(),
        resume: settings.session_id.clone(),
        max,
    });

    let request = Request {
        launch,
        wsl,
        initialize: Some(initialize),
        bidirectional: true,
        content: content(&turn.prompt.prompt, &settings.attachments),
        session_id,
        permissions: plan.guards_ask_mode_shell,
        inventory: true,
        usage: true,
        text_only: false,
        idle_timeout_ms: settings.idle_timeout_ms,
        drain_cap: host.drain_cap(settings.timeout_ms)?,
        context_usage_timeout: host.context_usage_timeout()?,
        live,
        reply,
    };
    Ok(Ready { request, model: plan.model })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn vars(value: Value) -> Map<String, Value> {
        value.as_object().unwrap().clone()
    }

    #[test]
    fn a_sign_in_goes_to_a_proxy_on_this_machine_only() {
        let env = || vars(json!({ "PATH": "/bin" }));
        assert_eq!(process_env(env(), None, ""), env());
        let local = process_env(env(), None, "http://127.0.0.1:8080/x");
        assert_eq!(local["ANTHROPIC_BASE_URL"], "http://127.0.0.1:8080/x");
        assert!(!local.contains_key("ANTHROPIC_AUTH_TOKEN"));
        for remote in ["https://proxy.example.com", "https://localhost.example.com"] {
            assert_eq!(process_env(env(), None, remote)["ANTHROPIC_AUTH_TOKEN"], "coc");
        }
        let key = vars(json!({ "ANTHROPIC_API_KEY": "k" }));
        let own_key = process_env(env(), Some(&key), "https://proxy.example.com");
        assert!(!own_key.contains_key("ANTHROPIC_AUTH_TOKEN"));
        let chat = vars(json!({ "ANTHROPIC_BASE_URL": "https://own.example.com" }));
        let own = process_env(env(), Some(&chat), "https://proxy.example.com");
        assert_eq!(own["ANTHROPIC_BASE_URL"], "https://own.example.com");
        assert!(!own.contains_key("ANTHROPIC_AUTH_TOKEN"));
    }

    #[test]
    fn native_plugins_come_from_every_settings_file() {
        let dir = tempfile::tempdir().unwrap();
        let write = |file: &str, value: Value| {
            let file = dir.path().join(file);
            std::fs::create_dir_all(file.parent().unwrap()).unwrap();
            std::fs::write(file, value.to_string()).unwrap();
        };
        write("config/plugins/installed_plugins.json", json!({ "plugins": { "b@m": [] } }));
        write("config/settings.json", json!({ "enabledPlugins": { "a@m": true, "b@m": true } }));
        write("repo/.claude/settings.local.json", json!({ "enabledPlugins": { "c@m": false } }));
        write("repo/.claude/settings.json", json!("damaged"));
        let ids = native_plugins(&dir.path().join("config"), &dir.path().join("repo"));
        assert_eq!(ids, ["a@m", "b@m", "c@m"]);
    }

    #[test]
    fn a_text_only_question_has_no_tools_and_no_folder() {
        let cli = Cli { command: "/cli/claude".into(), ..Cli::default() };
        let asked = |text_only| Question { prompt: "hi".into(), text_only, ..Question::default() };
        let made = question(&Asker::Turns(&cli), &asked(true)).unwrap();
        let args = &made.launch.args;
        assert_eq!(args[..2], ["--tools", ""]);
        for arg in ["--safe-mode", "--permission-mode=default", "--no-session-persistence"] {
            assert!(args.iter().any(|given| given == arg), "{args:?}");
        }
        assert_eq!(made.launch.cwd, Some(temp_dir()));
        let env = made.launch.env.unwrap();
        for name in ["CLAUDE_CODE_DISABLE_THINKING", "CLAUDE_CODE_DISABLE_TERMINAL_TITLE"] {
            assert!(env.contains(&(name.into(), "1".into())), "{name}");
        }
        assert!(made.initialize.unwrap().contains(TEXT_ONLY_INSTRUCTIONS));
        let other = question(&Asker::Turns(&cli), &asked(false)).unwrap();
        assert!(!other.launch.args.iter().any(|arg| arg == "--tools"));
    }

    #[test]
    fn only_images_go_beside_the_text() {
        let dir = tempfile::tempdir().unwrap();
        let file = |name: &str, bytes: &[u8]| {
            let file = dir.path().join(name);
            std::fs::write(&file, bytes).unwrap();
            json!({ "type": "file", "path": file })
        };
        let image = file("a.png", b"\x89PNG\r\n\x1a\n0000");
        let text = file("a.txt", b"hello");
        assert_eq!(content("look", std::slice::from_ref(&text)), json!("look"));
        let both = content("look", &[text, image.clone()]);
        assert_eq!(both[0], json!({ "type": "text", "text": "look" }));
        assert_eq!(both[1]["source"]["media_type"], "image/png");
        assert_eq!(content("", &[image]).as_array().unwrap().len(), 1);
    }

    /// The starts Node made (`coc/test/agents/claude-launch-parity.test.ts`).
    #[cfg(target_os = "linux")]
    #[test]
    fn the_cli_starts_as_node_starts_it() {
        use crate::chat_turns::{Ask, CocTools, Prompt, Settings};
        use crate::turns::Turn;

        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().to_str().unwrap().to_owned();
        let write = |file: &str, value: Value| {
            let file = dir.path().join(file);
            std::fs::create_dir_all(file.parent().unwrap()).unwrap();
            std::fs::write(file, value.to_string().replace("<root>", &root)).unwrap();
        };
        write("config/settings.json", json!({ "enabledPlugins": { "mine@market": true } }));
        write("repo/.claude/settings.json", json!({ "enabledPlugins": { "repo@market": true } }));
        write(
            "skills/.coc-effective-skills.json",
            json!({ "claudePlugin": "<root>/skills-plugin" }),
        );
        let host = Host {
            env: vars(json!({ "CLAUDE_CONFIG_DIR": format!("{root}/config"), "PATH": "/bin" })),
            home: dir.path().join("home"),
            temp: "/the-temp".into(),
        };
        let cli = Cli {
            command: "/cli/claude".into(),
            sdk_version: "1".into(),
            coc_home: format!("{root}/home/.coc"),
            ..Cli::default()
        };
        let cases: Vec<Value> =
            serde_json::from_str(include_str!("../../tests/fixtures/claude-launch/launches.json"))
                .unwrap();
        assert_eq!(cases.len(), 4);
        for case in cases {
            let options: Value =
                serde_json::from_str(&case["options"].to_string().replace("<root>", &root))
                    .unwrap();
            let text = |key: &str| options[key].as_str().map(str::to_owned);
            let texts = |key: &str| -> Vec<String> {
                let items = options[key].as_array().into_iter().flatten();
                items.map(|item| item.as_str().unwrap().to_owned()).collect()
            };
            let turn = Turn {
                queue: 1,
                task_id: "t".into(),
                attempt: 1,
                process_id: "c".into(),
                repo_id: "r".into(),
                root_path: String::new(),
                task_type: "chat".into(),
                kind: "chat".into(),
                provider: "claude".into(),
                timeout_ms: None,
                payload: "{}".into(),
                config: "{}".into(),
            };
            let names = texts("cocTools");
            let prepared = Prepared {
                ask: Ask::new(turn, json!({})).unwrap(),
                settings: Settings {
                    mode: text("mode").unwrap(),
                    model: text("model"),
                    reasoning_effort: text("reasoningEffort"),
                    session_id: text("sessionId"),
                    working_directory: text("workingDirectory").unwrap(),
                    additional_directories: texts("additionalDirectories"),
                    read_only_directories: texts("readOnlyDirectories"),
                    mcp_servers: options["mcpServers"].as_object().cloned(),
                    plugin_directories: options
                        .get("pluginDirectories")
                        .map(|_| texts("pluginDirectories")),
                    guard_commands: options["guardCommands"] == true,
                    ..Settings::default()
                },
                prompt: Prompt {
                    prompt: text("prompt").unwrap(),
                    system_message: options.get("systemMessage").cloned(),
                    skill_directories: texts("skillDirectories"),
                    excluded_tools: texts("excludedTools"),
                    ..Prompt::default()
                },
                tools: (!names.is_empty()).then(|| CocTools {
                    url: "<url>".into(),
                    token: "<token>".into(),
                    names,
                    overrides: Vec::new(),
                }),
            };
            let request = ready(&prepared, &cli, &host, None, None).unwrap().request;
            let mut args = request.launch.args;
            args.truncate(args.len() - STREAM_JSON_ARGS.len());
            let session = match prepared.settings.session_id {
                None => request.session_id.as_str(),
                Some(_) => "<uuid>",
            };
            let made = json!({
                "command": request.launch.command,
                "args": args,
                "cwd": request.launch.cwd,
                "initialize": serde_json::from_str::<Value>(&request.initialize.unwrap()).unwrap(),
                "bidirectional": request.bidirectional,
                "content": request.content,
            });
            let made = made
                .to_string()
                .replace(&root, "<root>")
                .replace("/the-temp", "<tmp>")
                .replace(session, "<uuid>");
            let made: Value = serde_json::from_str(&made).unwrap();
            assert_eq!(json_args(&made), json_args(&case["launch"]), "{}", case["name"]);
        }
    }

    /// `launch` with the arguments that are JSON read, so key order is no matter.
    #[cfg(target_os = "linux")]
    fn json_args(launch: &Value) -> Value {
        let mut launch = launch.clone();
        for arg in launch["args"].as_array_mut().unwrap() {
            if let Some(value) = arg
                .as_str()
                .filter(|arg| arg.starts_with('{'))
                .and_then(|arg| serde_json::from_str(arg).ok())
            {
                *arg = value;
            }
        }
        launch
    }
}
