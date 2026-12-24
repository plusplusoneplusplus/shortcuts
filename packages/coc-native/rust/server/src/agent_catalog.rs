//! What the agents' command line tools say about their account
//! (`COC_STORE_OWNER_AGENT_CATALOG=server`): the models it can use and its
//! plan usage, for Copilot, Codex and Claude. `ExtensionService` answers its
//! provider list from here (`services::agent_providers`), and Node asks here
//! instead of starting the tools itself (coc's `agents/server-agent-catalog.ts`).
//!
//! Node still finds the tools, since the desktop app's are inside its own
//! package, and says how each one starts ([`Launch`]). No token crosses the
//! channel: a tool gets this process's environment, and the sign-ins that
//! Copilot and Claude Code saved are read here.
//!
//! Operations, on the internal channel as `store/agent_catalog/<op>`:
//!
//! - `models` `{provider, launch}` → `{"json": text}` or `{"error"}`: asks the
//!   tool now, or joins a read that runs.
//! - `forget` `{provider?}`: drops what is known of the provider's models, or
//!   of everyone's, after an install or a sign-in.
//! - `quota` `{providers: [{id, enabled, launch}]}` → [`Quota`]: asks every
//!   enabled provider now, or joins a read that runs.

use std::collections::HashMap;
use std::process::Stdio;
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::time::Duration;

use auth::claude::{self, ClaudeCredentialSources, ClaudeRefreshOptions, ClaudeTokenOptions};
use auth::oauth::ReqwestTransport;
use coc_base::store_owner::StoreId;
use coc_base::CancellationToken;
use coc_native_core::agent_rules::{claude as claude_rules, copilot as copilot_rules};
use coc_native_core::child_process::inherited_env;
use coc_native_core::claude::quota::{oauth_usage_quota, QuotaSnapshot};
use coc_native_core::codex::service::{catalog_models, rate_limits_quota};
use coc_native_core::codex::{rpc as codex_rpc, CodexAppServerSpawnOptions};
use coc_native_core::copilot::quota::normalize_account_quota;
use coc_native_core::providers::util::iso_from_millis;
use coc_native_core::ralph::json::Js;
use coc_native_core::transcripts::json::Json;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::sync::watch;
use tokio::time::Instant;

use crate::codex_turns::{exec_file, MODELS_TIMEOUT as CODEX_MODELS_TIMEOUT};
use crate::copilot_cli::CopilotCli;
use crate::internal::{ChannelError, ErrorCode, Registry};

/// How long a model list is used before it is read again in the background.
const MODELS_FRESH: Duration = Duration::from_secs(5 * 60);
/// How long a provider that listed nothing is left alone.
const MODELS_RETRY: Duration = Duration::from_secs(30);
const CLAUDE_MODELS_TIMEOUT: Duration = Duration::from_secs(15);
const CLAUDE_QUOTA_TIMEOUT: Duration = Duration::from_secs(30);
/// How long Claude Code gets to exit once its input has ended.
const CLAUDE_EXIT_GRACE: Duration = Duration::from_secs(5);
const CLAUDE_USAGE_URL: &str = "https://api.anthropic.com/api/oauth/usage";

/// How a provider's tool starts, or why it can't.
#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Launch {
    pub command: String,
    pub args: Vec<String>,
    /// What it needs changed in this process's environment.
    pub set: HashMap<String, String>,
    pub unset: Vec<String>,
    pub error: Option<String>,
    /// Added to an error, to say how the tool was started.
    pub note: String,
    /// Copilot: the app its Microsoft sign-in is for.
    pub entra_client_id: Option<String>,
    /// Codex: the proxy its `args` send it to, which must answer before a
    /// question is asked: Codex itself waits for it without an end.
    pub proxy: String,
    /// Claude: the version it is told that CoC speaks for.
    pub sdk_version: String,
    /// Claude: what its last turn said about the plan, as `quotaSnapshots`,
    /// for an account whose usage can't be read.
    pub turn_quota: Option<Value>,
}

impl Launch {
    pub fn env(&self) -> Vec<(String, String)> {
        let changed = |name: &str| {
            let same = |other: &String| match cfg!(windows) {
                true => other.eq_ignore_ascii_case(name),
                false => other == name,
            };
            self.set.keys().any(same) || self.unset.iter().any(same)
        };
        let mut env = inherited_env();
        env.retain(|(name, _)| !changed(name));
        env.extend(self.set.iter().map(|(name, value)| (name.clone(), value.clone())));
        env
    }

    pub(crate) fn codex(&self) -> CodexAppServerSpawnOptions {
        CodexAppServerSpawnOptions {
            command: self.command.clone(),
            prefix_args: self.args.clone(),
            env: Some(self.env()),
        }
    }
}

/// A provider whose plan usage is asked for.
#[derive(Clone, Debug, Default, Deserialize)]
pub struct Asked {
    pub id: String,
    #[serde(default)]
    pub enabled: bool,
    #[serde(default)]
    pub launch: Launch,
}

/// One limit of a plan; `None` for what the provider does not say.
#[derive(Clone, Debug, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Limit {
    pub r#type: String,
    pub is_unlimited_entitlement: Option<bool>,
    pub used_requests: Option<f64>,
    pub entitlement_requests: Option<f64>,
    /// 0 to 1.
    pub remaining_percentage: Option<f64>,
    pub usage_allowed_with_exhausted_quota: Option<bool>,
    pub overage: Option<f64>,
    pub reset_date: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderQuota {
    pub id: String,
    pub quota_types: Vec<Limit>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

/// The enabled providers' plan usage, and when it was read.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Quota {
    pub providers: Vec<ProviderQuota>,
    pub last_updated: String,
}

/// A provider's models, as it lists them.
pub type Models = Arc<Vec<Js>>;
type ModelsRead = Result<Models, String>;

/// A read that runs on its own task, so that a caller that goes away neither
/// stops it nor makes the next one start over.
type Reading<T> = watch::Receiver<Option<T>>;

/// What the read found; `None` when it broke off.
async fn outcome<T: Clone>(mut reading: Reading<T>) -> Option<T> {
    reading.wait_for(Option::is_some).await.ok()?.clone()
}

#[derive(Default)]
struct KnownModels {
    /// The last list that had any.
    models: Option<(Models, Instant)>,
    retry_at: Option<Instant>,
    reading: Option<Reading<ModelsRead>>,
}

#[derive(Default)]
struct KnownQuota {
    quota: Option<Quota>,
    reading: Option<Reading<Quota>>,
}

#[derive(Default)]
struct Known {
    models: Mutex<HashMap<String, Arc<Mutex<KnownModels>>>>,
    quota: Mutex<KnownQuota>,
}

#[derive(Clone, Default)]
pub struct AgentCatalog(Arc<Known>);

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

fn body<T: serde::de::DeserializeOwned>(body: Value) -> Result<T, ChannelError> {
    serde_json::from_value(body)
        .map_err(|error| ChannelError::new(ErrorCode::InvalidArgument, error.to_string()))
}

impl AgentCatalog {
    /// Serve the operations on `registry`.
    pub fn register(&self, registry: &mut Registry) {
        let area = StoreId::AgentCatalog.as_str();
        let catalog = self.clone();
        registry.register(area, "models", move |request| {
            let catalog = catalog.clone();
            async move {
                #[derive(Deserialize)]
                struct Request {
                    provider: String,
                    launch: Launch,
                }
                let Request { provider, launch } = body(request)?;
                Ok(match catalog.fresh_models(&provider, &launch).await {
                    Ok(models) => json!({ "json": Js::Arr(models.to_vec()).to_json() }),
                    Err(error) => json!({ "error": error }),
                })
            }
        });
        let catalog = self.clone();
        registry.register(area, "forget", move |request| {
            let catalog = catalog.clone();
            async move {
                catalog.forget_models(request["provider"].as_str());
                Ok(json!({}))
            }
        });
        let catalog = self.clone();
        registry.register(area, "quota", move |request| {
            let catalog = catalog.clone();
            async move {
                #[derive(Deserialize)]
                struct Request {
                    providers: Vec<Asked>,
                }
                let Request { providers } = body(request)?;
                let quota = catalog.fresh_quota(providers).await;
                let quota = quota.map_err(|error| ChannelError::new(ErrorCode::Internal, error))?;
                serde_json::to_value(quota)
                    .map_err(|error| ChannelError::new(ErrorCode::Internal, error.to_string()))
            }
        });
    }

    /// Forget `provider`'s models, or everyone's. A read that runs is not kept.
    pub fn forget_models(&self, provider: Option<&str>) {
        let mut models = lock(&self.0.models);
        match provider {
            Some(provider) => drop(models.remove(provider)),
            None => models.clear(),
        }
    }

    /// The provider's models without waiting for its tool when a list is
    /// known; an old one is read again in the background. Empty when the tool
    /// can't say, which is not asked again for [`MODELS_RETRY`].
    pub async fn models(&self, provider: &str, launch: &Launch) -> Models {
        let known = self.known_models(provider);
        let reading = {
            let mut state = lock(&known);
            let now = Instant::now();
            let retry = state.retry_at.is_none_or(|at| now >= at);
            if let Some((models, read_at)) = state.models.clone() {
                if now - read_at >= MODELS_FRESH && retry {
                    read_models(&known, &mut state, provider, launch);
                }
                return models;
            }
            if state.reading.is_none() && !retry {
                return Models::default();
            }
            read_models(&known, &mut state, provider, launch)
        };
        outcome(reading).await.and_then(Result::ok).unwrap_or_default()
    }

    /// The provider's models as its tool lists them now.
    pub async fn fresh_models(&self, provider: &str, launch: &Launch) -> ModelsRead {
        let known = self.known_models(provider);
        let reading = read_models(&known, &mut lock(&known), provider, launch);
        outcome(reading).await.unwrap_or_else(|| Err(broken_off("model list")))
    }

    fn known_models(&self, provider: &str) -> Arc<Mutex<KnownModels>> {
        Arc::clone(lock(&self.0.models).entry(provider.to_owned()).or_default())
    }

    /// The plan usage read last.
    pub fn known_quota(&self) -> Option<Quota> {
        lock(&self.0.quota).quota.clone()
    }

    /// The plan usage of the enabled ones of `providers`, read now.
    pub async fn fresh_quota(&self, providers: Vec<Asked>) -> Result<Quota, String> {
        let reading = {
            let mut state = lock(&self.0.quota);
            match &state.reading {
                Some(reading) => reading.clone(),
                None => {
                    let (done, reading) = watch::channel(None);
                    state.reading = Some(reading.clone());
                    let known = Arc::clone(&self.0);
                    tokio::spawn(async move {
                        let _ending = Ending(|| lock(&known.quota).reading = None);
                        let quota = read_quota(providers).await;
                        lock(&known.quota).quota = Some(quota.clone());
                        let _ = done.send(Some(quota));
                    });
                    reading
                }
            }
        };
        outcome(reading).await.ok_or_else(|| broken_off("plan usage"))
    }
}

/// Runs when it goes, so a read that panics does not block the next one.
struct Ending<F: FnMut()>(F);

impl<F: FnMut()> Drop for Ending<F> {
    fn drop(&mut self) {
        (self.0)();
    }
}

fn broken_off(what: &str) -> String {
    format!("reading the {what} broke off")
}

/// The read of the provider's models that runs, or a new one. `state` is
/// `known`'s.
fn read_models(
    known: &Arc<Mutex<KnownModels>>,
    state: &mut KnownModels,
    provider: &str,
    launch: &Launch,
) -> Reading<ModelsRead> {
    if let Some(reading) = &state.reading {
        return reading.clone();
    }
    let (done, reading) = watch::channel(None);
    state.reading = Some(reading.clone());
    let (known, provider, launch) = (Arc::clone(known), provider.to_owned(), launch.clone());
    tokio::spawn(async move {
        let _ending = Ending(|| lock(&known).reading = None);
        let read = list_models(&provider, &launch).await;
        let failure = match &read {
            Ok(models) if models.is_empty() => Some("an empty list"),
            Ok(_) => None,
            Err(error) => Some(error.as_str()),
        };
        {
            let mut state = lock(&known);
            match (failure, &read) {
                (None, Ok(models)) => {
                    state.models = Some((Arc::clone(models), Instant::now()));
                    state.retry_at = None;
                }
                (failure, _) => {
                    let failure = failure.unwrap_or_default();
                    eprintln!("[coc-server] reading the models of {provider}: {failure}");
                    state.retry_at = Some(Instant::now() + MODELS_RETRY);
                }
            }
        }
        let _ = done.send(Some(read));
    });
    reading
}

// ── Models ──────────────────────────────────────────────────────────────────

async fn list_models(provider: &str, launch: &Launch) -> ModelsRead {
    if let Some(error) = &launch.error {
        return Err(error.clone());
    }
    let models = match provider {
        "copilot" => {
            let cli = CopilotCli::start(launch).await?;
            let models = cli.call("models.list", "{}").await;
            // The list need not wait for the CLI to end.
            tokio::spawn(cli.stop());
            copilot_rules::models(&models?)
        }
        "codex" => {
            let args = ["debug", "models"];
            let printed = exec_file(&launch.codex(), &args, CODEX_MODELS_TIMEOUT).await?;
            let models = catalog_models(&printed).ok_or("Codex did not list its models as JSON")?;
            js(&models)
        }
        "claude" => match claude_models(launch).await {
            Ok(models) => models,
            Err(error) => {
                eprintln!("[coc-server] {error}; using the built-in list of Claude models");
                claude_rules::fallback_models()
            }
        },
        _ => return Err(format!("the models of {provider} are not read here")),
    };
    match models {
        Js::Arr(models) => Ok(Arc::new(models)),
        _ => Ok(Models::default()),
    }
}

fn js(json: &Json) -> Js {
    Js::parse(&json.stringify()).unwrap_or(Js::Null)
}

/// The models in Claude Code's answer to `initialize`.
async fn claude_models(launch: &Launch) -> Result<Js, String> {
    const ARGS: [&str; 8] = [
        "--output-format",
        "stream-json",
        "--verbose",
        "--input-format",
        "stream-json",
        "--setting-sources=",
        "--tools",
        "",
    ];
    const INITIALIZE: &str = concat!(
        r#"{"type":"control_request","request_id":"init-1","request":{"subtype":"initialize"}}"#,
        "\n"
    );
    let mut command = tokio::process::Command::new(&launch.command);
    command
        .args(&launch.args)
        .args(ARGS)
        .env_clear()
        .envs(launch.env())
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true);
    #[cfg(windows)]
    command.creation_flags(0x0800_0000);
    let mut child = command.spawn().map_err(|error| {
        coc_native_core::child_process::spawn_error_message(&launch.command, &error)
    })?;
    let (stdin, stdout) = (child.stdin.take(), child.stdout.take());
    let (Some(mut stdin), Some(stdout)) = (stdin, stdout) else {
        return Err("Claude CLI did not expose stdio pipes".to_owned());
    };
    let answered = tokio::time::timeout(CLAUDE_MODELS_TIMEOUT, async move {
        // A CLI that exited already says so below.
        let _ = stdin.write_all(INITIALIZE.as_bytes()).await;
        drop(stdin);
        let mut lines = BufReader::new(stdout).lines();
        while let Ok(Some(line)) = lines.next_line().await {
            match claude_rules::cli_models(&Js::str(line)) {
                Js::Undef => {}
                Js::Null => {
                    let error =
                        "Claude CLI initialize response did not include valid model metadata";
                    return Err(error.to_owned());
                }
                models => return Ok(models),
            }
        }
        Err("Claude CLI exited before returning model metadata".to_owned())
    });
    let answered =
        answered.await.unwrap_or_else(|_| Err("Claude model discovery timed out".into()));
    tokio::spawn(async move {
        // Its input has ended, so it exits by itself; killed if it does not.
        let _ = tokio::time::timeout(CLAUDE_EXIT_GRACE, child.wait()).await;
    });
    answered
}

// ── Plan usage ──────────────────────────────────────────────────────────────

/// Every enabled provider's usage, all asked at once.
async fn read_quota(providers: Vec<Asked>) -> Quota {
    let reads: Vec<_> = providers
        .into_iter()
        .filter(|asked| asked.enabled)
        .map(|asked| {
            let id = asked.id.clone();
            (id, tokio::spawn(async move { provider_quota(&asked).await }))
        })
        .collect();
    let mut providers = Vec::with_capacity(reads.len());
    for (id, read) in reads {
        let read = read.await.unwrap_or_else(|error| Err(error.to_string()));
        let (quota_types, error) = match read {
            Ok(limits) => (limits, None),
            Err(error) => {
                eprintln!("[coc-server] reading the plan usage of {id}: {error}");
                (Vec::new(), Some(error))
            }
        };
        providers.push(ProviderQuota { id, quota_types, error });
    }
    let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH);
    let last_updated = iso_from_millis(now.map_or(0, |now| now.as_millis() as i64));
    Quota { providers, last_updated }
}

async fn provider_quota(Asked { id, launch, .. }: &Asked) -> Result<Vec<Limit>, String> {
    // It can't be asked.
    if id == "freehand" {
        return Ok(Vec::new());
    }
    if let Some(error) = &launch.error {
        return Err(error.clone());
    }
    match id.as_str() {
        "copilot" => copilot_quota(launch).await.map_err(|error| format!("{error}{}", launch.note)),
        "codex" => {
            let spawn = launch.codex();
            let read = move || codex_rpc::read_rate_limits(&spawn, codex_rpc::RATE_LIMITS_TIMEOUT);
            let read =
                tokio::task::spawn_blocking(read).await.map_err(|error| error.to_string())?;
            let answer = read?.and_then(|text| Json::parse(&text)).unwrap_or(Json::Null);
            Ok(limits(&js(&rate_limits_quota(&answer))))
        }
        "claude" => {
            let usage = tokio::time::timeout(CLAUDE_QUOTA_TIMEOUT, claude_usage()).await;
            let read = usage.ok().flatten().unwrap_or_default();
            if !read.is_empty() {
                return Ok(read);
            }
            Ok(launch
                .turn_quota
                .as_ref()
                .map(|quota| limits(&Js::from_value(quota)))
                .unwrap_or_default())
        }
        _ => Err(format!("the plan usage of {id} is not read here")),
    }
}

/// The limits of a `{quotaSnapshots}`.
fn limits(quota: &Js) -> Vec<Limit> {
    let number = |value: Js| match value {
        Js::Num(number) => Some(number),
        _ => None,
    };
    let flag = |value: Js| match value {
        Js::Bool(flag) => Some(flag),
        _ => None,
    };
    let limit = |(kind, snapshot): (String, Js)| Limit {
        r#type: kind,
        is_unlimited_entitlement: flag(snapshot.prop("isUnlimitedEntitlement")),
        used_requests: number(snapshot.prop("usedRequests")),
        entitlement_requests: number(snapshot.prop("entitlementRequests")),
        remaining_percentage: number(snapshot.prop("remainingPercentage")),
        usage_allowed_with_exhausted_quota: flag(snapshot.prop("usageAllowedWithExhaustedQuota")),
        overage: number(snapshot.prop("overage")),
        reset_date: match snapshot.prop("resetDate") {
            Js::Str(date) => Some(date),
            _ => None,
        },
    };
    quota.prop("quotaSnapshots").spread_entries().into_iter().map(limit).collect()
}

async fn copilot_quota(launch: &Launch) -> Result<Vec<Limit>, String> {
    let cli = CopilotCli::start(launch).await?;
    let quota = cli.call("account.getQuota", "{}").await;
    tokio::spawn(cli.stop());
    let quota = quota?.stringify().and_then(|text| Json::parse(&text)).unwrap_or(Json::Null);
    Ok(limits(&js(&normalize_account_quota(&quota))))
}

/// The usage of the account Claude Code is signed in to; `None` when it can't
/// be read. A refused token is renewed once.
async fn claude_usage() -> Option<Vec<Limit>> {
    let home = coc_base::paths::home_dir()?;
    // The sign-in is the user's, so every CoC on this machine shares the locks.
    let locks = home.join(".coc").join("auth").join("claude").join("locks");
    let mut folders = tokio::fs::DirBuilder::new();
    folders.recursive(true);
    #[cfg(unix)]
    folders.mode(0o700);
    folders.create(&locks).await.ok()?;
    let sources = ClaudeCredentialSources {
        home_dir: home,
        credentials_file_override: std::env::var_os("CLAUDE_CREDENTIALS_FILE")
            .filter(|file| !file.is_empty())
            .and_then(|file| std::path::absolute(file).ok()),
        skip_keychain: false,
    };
    let sources = Arc::new((sources, locks));
    let mut token = claude_token(&sources, false).await?;
    let client = reqwest::Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .ok()?;
    let ask = |token: &str| client.get(CLAUDE_USAGE_URL).bearer_auth(token).send();
    let mut answer = ask(&token).await.ok()?;
    if answer.status() == reqwest::StatusCode::UNAUTHORIZED {
        let renewed = claude_token(&sources, true).await?;
        if renewed == token {
            return None;
        }
        token = renewed;
        answer = ask(&token).await.ok()?;
    }
    if !answer.status().is_success() {
        return None;
    }
    let usage: Value = serde_json::from_slice(&answer.bytes().await.ok()?).ok()?;
    let limit = |(kind, snapshot): (String, QuotaSnapshot)| Limit {
        r#type: kind,
        is_unlimited_entitlement: Some(false),
        used_requests: Some(snapshot.used_requests),
        entitlement_requests: Some(QuotaSnapshot::ENTITLEMENT_REQUESTS),
        remaining_percentage: Some(snapshot.remaining_percentage),
        usage_allowed_with_exhausted_quota: Some(snapshot.usage_allowed_with_exhausted_quota),
        overage: Some(snapshot.overage),
        reset_date: snapshot.reset_date,
    };
    Some(oauth_usage_quota(&usage).into_iter().map(limit).collect())
}

type ClaudeSources = (ClaudeCredentialSources, std::path::PathBuf);

/// Claude Code's saved sign-in, renewed when it ran out or on `force_refresh`.
async fn claude_token(sources: &Arc<ClaudeSources>, force_refresh: bool) -> Option<String> {
    let (sources, runtime) = (Arc::clone(sources), tokio::runtime::Handle::current());
    // Its store work blocks.
    let read = tokio::task::spawn_blocking(move || {
        let options = ClaudeTokenOptions {
            sources: &sources.0,
            coordination_dir: &sources.1,
            refresh: ClaudeRefreshOptions::default(),
            force_refresh,
        };
        let deadline = Instant::now() + CLAUDE_QUOTA_TIMEOUT;
        let cancel = CancellationToken::new();
        runtime.block_on(claude::acquire_token(&ReqwestTransport, &options, &cancel, deadline))
    });
    read.await.ok()?.ok().map(|token| token.access_token.expose().to_owned())
}
