//! What a chat turn and the provider settings ask about the agents' tools when
//! no Node server runs ([`crate::own_answers`]): the entry of its model, which
//! Claude Code to start, which version runs in WSL, which providers there are,
//! how one is installed, and how Copilot is asked for a small answer. Node's
//! words for them are in coc's `server/executors/front-turns.ts`,
//! `server/queue/front-queue.ts` and
//! `server/agent-providers/front-agent-providers.ts`.
//!
//! A tool is looked for on every question, so one installed meanwhile is found.
//! On purpose unlike Node:
//!
//! - A Copilot model is looked up in Copilot's own list, also when another
//!   provider is the default.
//! - Only native programs are started, never a tool's JavaScript.
//! - Freehand stays Node's.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, PoisonError};
use tokio::time::Instant;

use chrono::{DateTime, TimeDelta, Utc};
use coc_native_core::agent_rules;
use coc_native_core::ralph::json::Js;
use coc_native_core::shared_helpers;
use serde_json::{json, Value};

use crate::agent_catalog::{AgentCatalog, Asked, Launch, Models, Quota};
use crate::chat_database::ChatDatabase;
use crate::claude_run::proxy_env;
use crate::codex_provider::find_codex;
use crate::copilot_clis::CliSettings;
use crate::live_config::LiveConfig;
use crate::one_shot::{OneShots, Question, Reply, STUCK};
use crate::own_pages::installed;
use crate::services::sandbox_service::{blocking, read_records};
use crate::stores::Stores;
use crate::turn_after::known_provider;

/// How long plan usage that was read is good for choosing an agent (coc's
/// `AGENT_PROVIDERS_QUOTA_REFRESH_INTERVAL_MS`).
const USAGE_AGE: TimeDelta = TimeDelta::minutes(5);

/// `CLAUDE_AGENT_SDK_VERSION` of coc's `agents/claude-cli/query.ts`.
pub(crate) const CLAUDE_VERSION: &str = "0.3.327";

/// `CODEX_SDK_VERSION` of coc's `server/providers/provider-install.ts`.
pub(crate) const CODEX_VERSION: &str = "0.179.0";

/// The providers' tools on this computer.
pub struct OwnProviders {
    settings: Option<LiveConfig>,
    catalog: AgentCatalog,
    chats: Option<ChatDatabase>,
    data_dir: String,
    /// The coc package's `dist`: the tools are in a `node_modules` above it.
    dist: PathBuf,
    questions: OneShots,
    /// How the last install of a provider went: its `status`, and the `error`.
    installs: Mutex<HashMap<String, Value>>,
}

impl OwnProviders {
    pub fn new(stores: &Stores, data_dir: String, dist: &Path) -> Self {
        Self {
            settings: stores.settings.clone(),
            catalog: stores.agent_catalog.clone().unwrap_or_default(),
            chats: stores.chats.clone(),
            data_dir,
            dist: dist.to_owned(),
            questions: OneShots::default(),
            installs: Mutex::default(),
        }
    }

    /// `turn-model`: the catalog's entry for `model`, missing for an unknown one.
    pub async fn turn_model(&self, body: &Value) -> Value {
        let (provider, id) = (text(&body["provider"]), body["model"].as_str());
        let models = match self.models(provider).await {
            Ok(models) => models,
            Err(error) => return json!({ "error": error }),
        };
        match entry(provider, &models, id) {
            Ok(Some(model)) => json!({ "model": value(&model) }),
            Ok(None) => json!({}),
            Err(error) => json!({ "error": error }),
        }
    }

    /// The models `provider` lists, without waiting for its tool when they are
    /// known; none when the tool can't say. The error is for a provider that
    /// can't be used here.
    pub async fn models(&self, provider: &str) -> Result<Models, String> {
        self.check_enabled(provider)?;
        let launch = self.launch(provider)?;
        // Why a tool does not start is the turn's to report.
        let launch = launch.unwrap_or_else(|error| Launch { error: Some(error), ..<_>::default() });
        Ok(self.catalog.models(provider, &launch).await)
    }

    /// How much of the enabled providers' plans is used, read now.
    pub async fn usage(&self) -> Result<Quota, String> {
        let mut asked = Vec::new();
        for id in ["copilot", "codex", "claude"] {
            if self.enabled(id)? {
                let launch = self.launch(id)?;
                let launch =
                    launch.unwrap_or_else(|error| Launch { error: Some(error), ..<_>::default() });
                asked.push(Asked { id: id.to_owned(), enabled: true, launch });
            }
        }
        self.catalog.fresh_quota(asked).await
    }

    /// The agent of new chats and terminals by the rules of the settings (coc's
    /// `resolveDefaultProvider` in `server/routes/index.ts`): `provider` and why
    /// that one. The error is why there is none.
    pub async fn pick(&self) -> Result<Value, String> {
        let config = self.config()?;
        if config.prop("features").prop("autoAgentProviderRouting") != Js::Bool(true) {
            return Err(
                "Auto provider routing requires features.autoAgentProviderRouting: true".into()
            );
        }
        let usage = match self.catalog.known_quota().filter(is_recent) {
            Some(usage) => usage,
            None => self.usage().await?,
        };
        let mut available = json!({});
        for id in ["copilot", "codex", "claude", "freehand"] {
            let why = match self.enabled(id)? {
                // Why Copilot does not start is the turn's to report.
                true if id == "copilot" => None,
                true => self.launch(id).and_then(|launch| launch).err(),
                false => Some(format!("{} provider is disabled.", label(id)?)),
            };
            available[id] = json!({ "enabled": self.enabled(id)?, "available": why.is_none() });
            if let Some(why) = why {
                available[id]["reason"] = json!(why);
            }
        }
        let rules = value(&config.prop("agentProviderRouting").prop("auto"));
        let known =
            json!({ "providerAvailability": available, "quotaData": usage, "quotaStale": false });
        let picked = shared_helpers::pick_provider(&rules, &known);
        if picked["provider"].is_string() {
            return Ok(picked);
        }
        Err(match text(&picked["error"]) {
            "" => "Auto provider routing did not select a provider.".to_owned(),
            error => error.to_owned(),
        })
    }

    /// Give a task's `payload` the provider that CoC picks ([`Self::pick`]), and
    /// note in its context how it was picked; the provider.
    pub async fn choose(&self, payload: &mut Js) -> Result<String, String> {
        let picked = Js::from_value(&self.pick().await?);
        let named = picked.prop("provider");
        let provider = known_provider(&named)
            .ok_or_else(|| format!("CoC does not know the provider {}", named.js_string()))?;
        let mut routing = vec![("requested", Js::Bool(true))];
        for key in
            ["selectedByAuto", "provider", "fallbackUsed", "warnings", "decisions", "fallback"]
        {
            routing.push((key, picked.prop(key)));
        }
        payload.set("provider", Js::str(provider));
        let routing = vec![("autoProviderRouting", Js::obj(routing))];
        payload.set("context", payload.prop("context").spread(routing));
        Ok(provider.to_owned())
    }

    /// `claude-cli`: the Claude Code to start, or the `error` that stops the turn.
    pub fn claude_cli(&self) -> Value {
        let found = self.check_enabled("claude").and_then(|()| self.claude());
        match found.and_then(|command| Ok((command, self.base_url("claude")?))) {
            Ok((command, base_url)) => json!({
                "command": command,
                "sdkVersion": CLAUDE_VERSION,
                "baseUrl": base_url,
                "cocHome": self.data_dir,
            }),
            Err(error) => json!({ "error": error }),
        }
    }

    /// `wsl-agent`: [`version_in_wsl`](Self::version_in_wsl).
    pub async fn wsl_agent(&self, body: &Value) -> Value {
        match self.version_in_wsl(text(&body["provider"]), text(&body["folder"])).await {
            Ok(Some(version)) => json!({ "version": version }),
            Ok(None) => json!({}),
            Err(error) => json!({ "error": error }),
        }
    }

    /// The version to run in WSL for `folder`; `None` when its tool runs on
    /// this computer.
    pub async fn version_in_wsl(
        &self,
        provider: &str,
        folder: &str,
    ) -> Result<Option<String>, String> {
        match self.is_sandbox_in_wsl(folder).await? {
            true => self.version(provider).map(Some),
            false => Ok(None),
        }
    }

    /// `queue-provider`: why a chat can't move to `provider`, null when it can.
    pub fn unavailable(&self, provider: &str) -> Result<Value, String> {
        let name = label(provider)?;
        let why = if !self.enabled(provider)? {
            Some(format!("{name} provider is disabled."))
        } else if provider == "freehand" {
            Some(FREEHAND.to_owned())
        } else if provider != "copilot" && self.launch(provider)?.is_err() {
            Some(format!("Provider '{provider}' is unavailable."))
        } else {
            None
        };
        Ok(json!({ "unavailable": why }))
    }

    /// `agent-launch`: how `provider`'s tool starts, or the `error` why not.
    pub fn agent_launch(&self, body: &Value) -> Value {
        let provider = text(&body["provider"]);
        let launch = self.check_enabled(provider).and_then(|()| self.launch(provider)?);
        match launch {
            Ok(launch) => json!(launch),
            Err(error) => json!({ "error": error }),
        }
    }

    pub(crate) fn default_provider(&self) -> Result<String, String> {
        Ok(match self.config()?.prop("defaultProvider") {
            Js::Str(name) if label(&name).is_ok() => name,
            _ => "copilot".to_owned(),
        })
    }

    /// `agent-providers`: every provider, whether it is on and its tool there;
    /// with `check` also the tools of those that are off.
    pub fn all(&self, config_file: &str, check: bool) -> Result<Value, String> {
        let default = self.default_provider()?;
        let provider = |id: &str| {
            let on = self.enabled(id)?;
            let found = self.launch(id).and_then(|launch| launch);
            let error = found.as_ref().err().cloned().unwrap_or_default();
            let there = found.is_ok();
            let (locked, mut install) = (id == "copilot", json!({}));
            if ["codex", "claude"].contains(&id) {
                install = self.install_state(id, there);
            }
            let launch = match found {
                Ok(launch) if on => launch,
                _ if on => Launch { error: Some(error.clone()), ..<_>::default() },
                _ => {
                    let error = Some("its tool is not started here".to_owned());
                    Launch { error, ..<_>::default() }
                }
            };
            Ok(json!({
                "id": id,
                "label": label(id)?,
                "enabled": on,
                // Copilot can't be turned off; why it doesn't start is the turn's to report.
                "available": locked || (on && there),
                "reason": if on && !locked { &*error } else { "" },
                "locked": locked,
                "installStatus": text(&install["status"]),
                "installError": text(&install["error"]),
                "toolVersion": self.tool_version(id),
                "sdkAvailable": check && there,
                "sdkError": if check { &*error } else { "" },
                "launch": launch,
            }))
        };
        let all = ["copilot", "codex", "claude", "freehand"].into_iter().map(provider);
        Ok(json!({
            "configPath": config_file,
            "defaultProvider": default,
            "providers": all.collect::<Result<Vec<_>, String>>()?,
        }))
    }

    /// `provider-install`: what to give `npm install` and in which folder, or
    /// the providers that can be installed.
    pub fn install_plan(&self, provider: &str) -> Value {
        let spec = match provider {
            "codex" => Ok(format!("@openai/codex-sdk@{CODEX_VERSION}")),
            "claude" => claude_packages().map(|all| format!("{}@{CLAUDE_VERSION}", all[0])),
            _ => return json!({ "known": ["codex", "claude"] }),
        };
        // Beside `dist`, so that it lands in coc's own `node_modules`.
        let (Ok(spec), Some(folder)) = (spec, self.dist.parent()) else {
            return json!({ "available": false });
        };
        let there = matches!(self.launch(provider), Ok(Ok(_)));
        let mut state = self.install_state(provider, there);
        if state["status"] == "install-failed" {
            state = json!({ "status": "not-installed" });
        }
        json!({ "spec": spec, "folder": folder, "status": state["status"] })
    }

    /// The event `provider-install`: how one goes.
    pub fn installs(&self, body: &Value) {
        let state = body["state"].as_str().and_then(|state| serde_json::from_str(state).ok());
        if let (Some(provider), Some(state)) = (body["provider"].as_str(), state) {
            let mut installs = self.installs.lock().unwrap_or_else(PoisonError::into_inner);
            installs.insert(provider.to_owned(), state);
        }
    }

    /// `there`: whether the provider's tool is.
    fn install_state(&self, provider: &str, there: bool) -> Value {
        let installs = self.installs.lock().unwrap_or_else(PoisonError::into_inner);
        let last = installs.get(provider);
        let open =
            |last: &&Value| ["installing", "install-failed"].contains(&text(&last["status"]));
        match last.filter(open) {
            Some(last) => last.clone(),
            None => json!({ "status": if there { "installed" } else { "not-installed" } }),
        }
    }

    /// `copilot-transform`: over Copilot's own endpoint, or with its CLI, which
    /// a question with `cli` always needs.
    pub fn copilot_transform(&self, body: &Value) -> Result<Value, String> {
        let way = self.setting("copilot", "transformTransport")?;
        match &way {
            Js::Str(way) if way == "direct" && body["cli"] != true => {
                return Ok(json!({ "transport": "direct" }));
            }
            Js::Undef => {}
            Js::Str(way) if way == "sdk" || way == "direct" => {}
            _ => return Err(format!("unknown copilot.transformTransport: {}", way.js_string())),
        }
        let launch = self.launch("copilot")?;
        let launch = launch.unwrap_or_else(|error| Launch { error: Some(error), ..<_>::default() });
        Ok(json!({ "transport": "sdk", "launch": launch }))
    }

    /// `prompt-completion`: the default agent, and with `launch` how its tool
    /// starts. No agent for Freehand, which only Node can ask.
    pub fn completes_prompts(&self, launch: bool) -> Result<Value, String> {
        let provider = known_provider(&self.config()?.prop("defaultProvider")).unwrap_or("copilot");
        if provider == "freehand" {
            return Ok(json!({}));
        }
        if !launch {
            return Ok(json!({ "provider": provider }));
        }
        let launch = self.launch(provider)?;
        let launch = launch.unwrap_or_else(|error| Launch { error: Some(error), ..<_>::default() });
        Ok(json!({ "provider": provider, "launch": launch }))
    }

    /// The answer of `provider`'s model, outside any chat and with no tools of
    /// the user's.
    pub async fn ask(&self, provider: &str, question: &Question) -> Result<Reply, String> {
        self.check_enabled(provider)?;
        let launch = self.launch(provider)??;
        if provider != "copilot" {
            return self.questions.ask(provider, &launch, question).await;
        }
        let (none, deadline) = (Js::obj(vec![]), Instant::now() + question.limit + STUCK);
        let answer = self.questions.ask_new_copilot(&launch, question, none, deadline).await;
        answer.unwrap_or_else(|| Err("the Copilot CLI did not answer in time".into()))
    }

    fn check_enabled(&self, provider: &str) -> Result<(), String> {
        let name = label(provider)?;
        if !self.enabled(provider)? {
            return Err(format!(
                "{name} provider is currently disabled. Enable {name} in Admin settings to use it."
            ));
        }
        Ok(())
    }

    fn enabled(&self, provider: &str) -> Result<bool, String> {
        Ok(provider == "copilot" || self.setting(provider, "enabled")?.truthy())
    }

    pub(crate) fn base_url(&self, provider: &str) -> Result<String, String> {
        Ok(match self.setting(provider, "baseUrl")? {
            Js::Str(url) => url.trim().to_owned(),
            _ => String::new(),
        })
    }

    fn setting(&self, provider: &str, name: &str) -> Result<Js, String> {
        Ok(self.config()?.prop(provider).prop(name))
    }

    fn config(&self) -> Result<Js, String> {
        let live = self.settings.as_ref().and_then(LiveConfig::snapshot);
        Ok(live.ok_or("the settings are not open here")?.config)
    }

    pub(crate) fn copilot(&self) -> Result<CliSettings, String> {
        CliSettings::in_folder(&self.dist).ok_or_else(|| "the home folder is not known".to_owned())
    }

    /// How the provider's tool starts, or why it can't. The outer error is for
    /// one that is never started here.
    pub(crate) fn launch(&self, provider: &str) -> Result<Result<Launch, String>, String> {
        Ok(match provider {
            "copilot" => self.copilot().and_then(|settings| settings.catalog_launch()),
            "codex" => {
                let proxy = self.base_url("codex")?;
                find_codex(&self.dist).map(|program| Launch {
                    command: program.to_string_lossy().into_owned(),
                    args: coc_base::claude_proxy::codex_args(&proxy),
                    proxy,
                    ..Launch::default()
                })
            }
            "claude" => {
                let set = proxy_env(&self.base_url("claude")?);
                self.claude().map(|command| Launch {
                    command,
                    set,
                    sdk_version: CLAUDE_VERSION.into(),
                    ..Launch::default()
                })
            }
            "freehand" => return Err(FREEHAND.into()),
            _ => return Err(format!("unknown provider: {provider}")),
        })
    }

    /// The installed Claude Code (coc's `resolveClaudeCodeBinary`).
    fn claude(&self) -> Result<String, String> {
        let packages = claude_packages()?;
        let program = if cfg!(windows) { "claude.exe" } else { "claude" };
        let find = |name: &String| installed(&self.dist, &format!("{name}/{program}"));
        if let Some(found) = packages.iter().find_map(find) {
            return Ok(found.to_string_lossy().into_owned());
        }
        let (platform, arch) = (platform(), arch());
        Err(format!(
            "Claude Code is not installed (Claude Code CLI not found for {platform}-{arch} (@anthropic-ai/claude-agent-sdk-{platform}-{arch})). To enable Claude, run:\n  npm install {}@{CLAUDE_VERSION}\nThen authenticate with `claude` and restart CoC.",
            packages[0]
        ))
    }

    /// The version of this computer's own tool, which the one in WSL has too.
    fn version(&self, provider: &str) -> Result<String, String> {
        let package = match provider {
            "claude" => return Ok(CLAUDE_VERSION.into()),
            "codex" => "@openai/codex".to_owned(),
            "copilot" => format!("@github/copilot-sdk-{}-{}", platform(), arch()),
            _ => return Err(format!("{provider} does not run in WSL")),
        };
        let file = installed(&self.dist, &format!("{package}/package.json"));
        package_version(&file.ok_or_else(|| format!("{package} is not installed"))?)
    }

    /// The version of the tool that runs, for Settings: that of the package
    /// it is found in, so after an update it is the bundled one again. Empty
    /// when it is not there or CoC does not install it.
    fn tool_version(&self, provider: &str) -> String {
        let about = match provider {
            "codex" => installed(&self.dist, "@openai/codex/package.json"),
            "claude" => {
                self.claude().ok().map(|program| Path::new(&program).with_file_name("package.json"))
            }
            _ => None,
        };
        about.and_then(|about| package_version(&about).ok()).unwrap_or_default()
    }

    /// Whether `folder` belongs to a sandbox in a WSL distribution.
    async fn is_sandbox_in_wsl(&self, folder: &str) -> Result<bool, String> {
        let Some(database) = self.chats.as_ref().and_then(ChatDatabase::get) else {
            return Err("the sandboxes are in the chat database, which is not open".into());
        };
        let records = blocking(move || read_records(&database)).await?;
        let roots = records.iter().map(|record| record.prop("rootPath")).collect();
        let asked = Js::obj(vec![("dir", Js::str(folder)), ("roots", Js::Arr(roots))]);
        Ok(agent_rules::run("wsl.agentFolder", &asked)?.truthy())
    }
}

/// The `version` of the package.json `file`.
fn package_version(file: &Path) -> Result<String, String> {
    let about = std::fs::read(file).map_err(|error| format!("{}: {error}", file.display()))?;
    let about: Value = serde_json::from_slice(&about).unwrap_or_default();
    about["version"]
        .as_str()
        .map(str::to_owned)
        .ok_or_else(|| format!("{} has no version", file.display()))
}

const FREEHAND: &str = "Freehand can't run in this version of CoC. Choose another agent.";

fn label(provider: &str) -> Result<&'static str, String> {
    Ok(match provider {
        "copilot" => "Copilot",
        "codex" => "Codex",
        "claude" => "Claude",
        "freehand" => "Freehand",
        _ => return Err(format!("unknown provider: {provider}")),
    })
}

/// The entry for the model `id` (coc's `ProviderModels`): Claude's list has
/// short names, which other ids are matched to, and an entry for no model.
fn entry(provider: &str, models: &Models, id: Option<&str>) -> Result<Option<Js>, String> {
    if provider == "claude" {
        let asked = Js::obj(vec![("models", Js::Arr(models.to_vec())), ("id", Js::opt_str(id))]);
        return Ok(match agent_rules::run("model.findClaudeModel", &asked)? {
            Js::Num(at) => models.get(at as usize).cloned(),
            _ => None,
        });
    }
    let id = id.filter(|id| !id.is_empty());
    Ok(id.and_then(|id| models.iter().find(|model| model.prop("id") == Js::str(id)).cloned()))
}

/// Claude Code's packages for this computer, preferred first.
pub(crate) fn claude_packages() -> Result<Vec<String>, String> {
    let asked = Js::obj(vec![
        ("platform", Js::str(platform())),
        ("arch", Js::str(arch())),
        ("preferMusl", Js::Bool(cfg!(target_env = "musl"))),
    ]);
    match agent_rules::run("claude.binaryPackages", &asked)? {
        Js::Arr(names) => Ok(names.iter().map(Js::js_string).collect()),
        _ => Err("Claude Code has no package for this platform".into()),
    }
}

/// `process.platform`.
pub(crate) fn platform() -> &'static str {
    match std::env::consts::OS {
        "macos" => "darwin",
        "windows" => "win32",
        other => other,
    }
}

/// `process.arch`.
fn arch() -> &'static str {
    match std::env::consts::ARCH {
        "x86_64" => "x64",
        "aarch64" => "arm64",
        other => other,
    }
}

fn is_recent(usage: &Quota) -> bool {
    DateTime::parse_from_rfc3339(&usage.last_updated)
        .is_ok_and(|read| Utc::now().signed_duration_since(read) < USAGE_AGE)
}

fn text(value: &Value) -> &str {
    value.as_str().unwrap_or_default()
}

fn value(entry: &Js) -> Value {
    entry.stringify().and_then(|text| serde_json::from_str(&text).ok()).unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use coc_native_core::store::documents::Documents;

    use super::*;
    use crate::sandboxes::{COLLECTION, RECORDS_KEY};

    /// The tools in a coc installed under `dir`, with `config` as its settings.
    fn providers(dir: &Path, config: &str) -> OwnProviders {
        let file = dir.join("config.yaml");
        std::fs::write(&file, config).unwrap();
        let live = LiveConfig::default();
        live.open(file.to_str().unwrap(), None).unwrap();
        let dist = dir.join("node_modules").join("coc").join("dist");
        std::fs::create_dir_all(&dist).unwrap();
        OwnProviders {
            settings: Some(live),
            catalog: AgentCatalog::default(),
            chats: None,
            data_dir: "/data".into(),
            dist,
            questions: OneShots::default(),
            installs: Mutex::default(),
        }
    }

    fn install(dir: &Path, file: &str, text: &str) -> PathBuf {
        let file = dir.join("node_modules").join(file);
        std::fs::create_dir_all(file.parent().unwrap()).unwrap();
        coc_base::programs::write_program(&file, text).unwrap();
        file
    }

    #[test]
    fn the_claude_version_is_the_one_coc_installs() {
        let file = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../../../coc/src/agents/claude-cli/query.ts");
        let text = std::fs::read_to_string(file).unwrap();
        assert!(text.contains(&format!("CLAUDE_AGENT_SDK_VERSION = '{CLAUDE_VERSION}';")));
    }

    #[test]
    fn the_codex_version_is_the_one_coc_ships() {
        let dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../coc");
        let ts = std::fs::read_to_string(dir.join("src/server/providers/provider-install.ts"));
        assert!(ts.unwrap().contains(&format!("CODEX_SDK_VERSION = '{CODEX_VERSION}';")));
        let shipped: Value =
            serde_json::from_str(&std::fs::read_to_string(dir.join("package.json")).unwrap())
                .unwrap();
        assert_eq!(shipped["dependencies"]["@openai/codex-sdk"], CODEX_VERSION);
    }

    #[test]
    fn settings_show_the_version_of_the_tool_that_runs() {
        let dir = tempfile::tempdir().unwrap();
        let providers = providers(dir.path(), "{}\n");
        for provider in ["codex", "claude", "copilot", "freehand"] {
            assert_eq!(providers.tool_version(provider), "", "{provider}");
        }
        install(dir.path(), "@openai/codex/package.json", r#"{"version":"1.2.3"}"#);
        assert_eq!(providers.tool_version("codex"), "1.2.3");
        let package = &claude_packages().unwrap()[0];
        let program = if cfg!(windows) { "claude.exe" } else { "claude" };
        install(dir.path(), &format!("{package}/{program}"), "");
        install(dir.path(), &format!("{package}/package.json"), r#"{"version":"0.3.300"}"#);
        assert_eq!(providers.tool_version("claude"), "0.3.300");
    }

    #[test]
    fn says_which_claude_code_runs_or_why_none_does() {
        let dir = tempfile::tempdir().unwrap();
        let off = providers(dir.path(), "claude:\n  enabled: false\n");
        let why =
            "Claude provider is currently disabled. Enable Claude in Admin settings to use it.";
        assert_eq!(off.claude_cli(), json!({ "error": why }));
        let disabled = json!({ "unavailable": "Claude provider is disabled." });
        assert_eq!(off.unavailable("claude"), Ok(disabled));

        let config = "claude:\n  enabled: true\n  baseUrl: http://127.0.0.1:8099\n";
        let on = providers(dir.path(), config);
        let error = on.claude_cli()["error"].take();
        let package = &claude_packages().unwrap()[0];
        let install_it = format!("npm install {package}@{CLAUDE_VERSION}");
        assert!(error.as_str().unwrap().contains(&install_it), "{error}");
        let missing = json!({ "unavailable": "Provider 'claude' is unavailable." });
        assert_eq!(on.unavailable("claude"), Ok(missing));

        // Found without a restart.
        let program = if cfg!(windows) { "claude.exe" } else { "claude" };
        let command = install(dir.path(), &format!("{package}/{program}"), "");
        let found = json!({
            "command": command, "sdkVersion": CLAUDE_VERSION,
            "baseUrl": "http://127.0.0.1:8099", "cocHome": "/data",
        });
        assert_eq!(on.claude_cli(), found);
        assert_eq!(on.unavailable("claude"), Ok(json!({ "unavailable": null })));
        assert_eq!(on.unavailable("copilot"), Ok(json!({ "unavailable": null })));
        assert!(on.unavailable("other").is_err());
    }

    #[test]
    fn finds_the_entry_of_a_model() {
        let model = |id: &str| Js::obj(vec![("id", Js::str(id))]);
        let models = Models::new(vec![model("default"), model("sonnet")]);
        let found = |provider: &str, id: Option<&str>| {
            entry(provider, &models, id).unwrap().map(|model| model.prop("id").js_string())
        };
        assert_eq!(found("claude", None).as_deref(), Some("default"));
        assert_eq!(found("claude", Some("claude-sonnet-4.6")).as_deref(), Some("sonnet"));
        assert_eq!(found("claude", Some("other")), None);
        assert_eq!(found("copilot", Some("sonnet")).as_deref(), Some("sonnet"));
        assert_eq!(found("copilot", Some("claude-sonnet-4.6")), None);
        assert_eq!(found("codex", None), None);
    }

    #[test]
    fn the_version_in_wsl_is_that_of_this_computers_tool() {
        let dir = tempfile::tempdir().unwrap();
        let providers = providers(dir.path(), "{}\n");
        assert_eq!(providers.version("claude").as_deref(), Ok(CLAUDE_VERSION));
        assert_eq!(providers.version("codex").unwrap_err(), "@openai/codex is not installed");
        install(dir.path(), "@openai/codex/package.json", r#"{"version":"1.2.3"}"#);
        assert_eq!(providers.version("codex").as_deref(), Ok("1.2.3"));
    }

    #[tokio::test]
    async fn only_a_sandboxs_folder_runs_in_wsl() {
        let dir = tempfile::tempdir().unwrap();
        let chats = ChatDatabase::default();
        chats.open(dir.path().to_str().unwrap()).unwrap();
        let mut providers = providers(dir.path(), "{}\n");
        let asked = |folder: &str| json!({ "provider": "claude", "folder": folder });
        let box_1 = r"\\wsl.localhost\Ubuntu\home\me\box\1";
        let refused = providers.wsl_agent(&asked(box_1)).await;
        assert!(refused["error"].as_str().unwrap().contains("not open"), "{refused}");

        let documents = Documents::new(chats.get().unwrap(), COLLECTION).unwrap();
        for (id, status) in [("1", "ready"), ("2", "removed")] {
            let root = format!(r"\\wsl.localhost\Ubuntu\home\me\box\{id}");
            let record = json!({ "id": id, "status": status, "rootPath": root });
            documents.put(RECORDS_KEY, id, &record.to_string(), 0).unwrap();
        }
        providers.chats = Some(chats);
        for (folder, inside) in [
            (r"\\wsl$\ubuntu\home\me\box\1\app", true),
            (r"\\wsl$\ubuntu\home\me\box\2", false),
            (r"\\wsl$\debian\home\me\box\1", false),
            ("/home/me/box/1", false),
        ] {
            let version = if inside { json!({ "version": CLAUDE_VERSION }) } else { json!({}) };
            assert_eq!(providers.wsl_agent(&asked(folder)).await, version, "{folder}");
        }
    }

    #[test]
    fn asks_copilot_the_way_the_settings_say() {
        let dir = tempfile::tempdir().unwrap();
        let ask = |config: &str, cli: bool| {
            providers(dir.path(), config).copilot_transform(&json!({ "cli": cli }))
        };
        let sdk = "copilot:\n  transformTransport: sdk\n";
        assert_eq!(ask("{}\n", false), Ok(json!({ "transport": "direct" })));
        for (config, cli) in [("{}\n", true), (sdk, false)] {
            let answer = ask(config, cli).unwrap();
            assert_eq!(answer["transport"], "sdk");
            // A computer without the CLI has the reason instead.
            let launch: Launch = serde_json::from_value(answer["launch"].clone()).unwrap();
            assert_ne!(launch.command.is_empty(), launch.error.is_none());
        }
    }

    #[tokio::test]
    async fn a_provider_that_is_off_has_an_error_and_a_missing_tool_no_models() {
        let dir = tempfile::tempdir().unwrap();
        let ask = json!({ "provider": "codex", "model": "m" });
        let off = providers(dir.path(), "codex:\n  enabled: false\n");
        let error = off.turn_model(&ask).await["error"].take();
        assert!(error.as_str().unwrap().starts_with("Codex provider is currently disabled."));
        let on = providers(dir.path(), "codex:\n  enabled: true\n");
        assert_eq!(on.turn_model(&ask).await, json!({}));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn asks_the_installed_tool_for_its_models() {
        let dir = tempfile::tempdir().unwrap();
        let on = providers(dir.path(), "claude:\n  enabled: true\n");
        let model = json!({ "value": "sonnet", "displayName": "Mine", "description": "" });
        let answer = json!({
            "type": "control_response",
            "response": {
                "subtype": "success", "request_id": "init-1", "response": { "models": [model] },
            },
        });
        let script = format!("#!/bin/sh\necho '{answer}'\n");
        install(dir.path(), &format!("{}/claude", claude_packages().unwrap()[0]), &script);
        let ask = json!({ "provider": "claude", "model": "claude-sonnet-4.6" });
        assert_eq!(on.turn_model(&ask).await["model"]["name"], "Mine");
    }
}
