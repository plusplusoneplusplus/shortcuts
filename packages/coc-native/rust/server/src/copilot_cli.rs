//! A Copilot CLI process of this process's own, for what is not a chat turn:
//! the model list and the account's plan usage (`agent_catalog`), and the
//! completion of prompts (`prompt_completion`). It speaks
//! the same connection as the turns ([`Conn`]).
//!
//! The CLI starts in this process's environment with what the [`Launch`]
//! changes. The token its CLI stored for the account it selected is read here
//! ([`stored_token`]), and only passed on when the CLI finds no sign-in of its
//! own, or only GitHub CLI's.

use std::collections::HashMap;
use std::path::Path;
use std::sync::Arc;
use std::time::Duration;

use coc_native_core::copilot::stored_token::stored_token as read_stored_token;
use coc_native_core::copilot::{CopilotSpawnOptions, HEADLESS_ARGS};
use coc_native_core::ralph::json::Js;
use serde_json::json;
use tokio::sync::watch;
use tokio::time::timeout;

use crate::agent_catalog::Launch;
use crate::copilot_clis::{CliSettings, MICROSOFT_CLIENT_ID};
use crate::copilot_turns::Conn;
use crate::wsl_agent::WslAgent;

/// The protocol version CoC speaks.
const PROTOCOL_VERSION: f64 = 3.0;
/// How long a call may take, the start included.
const CALL_TIMEOUT: Duration = Duration::from_secs(60);
/// How long the CLI gets to say who is signed in.
const PROBE_TIMEOUT: Duration = Duration::from_secs(10);
/// How long the CLI gets for each step of ending.
const SHUTDOWN_TIMEOUT: Duration = Duration::from_secs(10);
/// With one of these set the CLI's sign-in is the environment's.
const TOKEN_VARIABLES: [&str; 4] =
    ["COPILOT_SDK_AUTH_TOKEN", "COPILOT_GITHUB_TOKEN", "GH_TOKEN", "GITHUB_TOKEN"];
const BAD_CONFIG: &str =
    "Copilot CLI credential config could not be read or contains invalid credentials.";

pub(crate) struct CopilotCli {
    conn: Arc<Conn>,
    closed: watch::Receiver<bool>,
}

impl CopilotCli {
    /// Start the CLI signed in to the account it selected.
    pub async fn start(launch: &Launch) -> Result<Self, String> {
        Self::start_hearing(launch, |_| ()).await
    }

    /// [`Self::start`], with `hear` called for each `session.event` of a
    /// session that no run follows: its params, JSON text.
    pub async fn start_hearing(
        launch: &Launch,
        hear: impl Fn(&str) + Send + Sync + 'static,
    ) -> Result<Self, String> {
        let token = stored_token(launch).await?;
        Self::open(launch, token.as_deref(), launch.entra_client_id.as_deref(), hear).await
    }

    async fn open(
        launch: &Launch,
        token: Option<&str>,
        entra_client_id: Option<&str>,
        hear: impl Fn(&str) + Send + Sync + 'static,
    ) -> Result<Self, String> {
        let mut env = launch.env();
        env.retain(|(name, _)| {
            name != "NODE_DEBUG" && name != "COPILOT_RUNTIME_PROCESS_FILE_LOGGING"
        });
        env.push(("COPILOT_RUNTIME_PROCESS_FILE_LOGGING".into(), "1".into()));
        let mut args = launch.args.clone();
        if let Some(token) = token {
            env.push(("COPILOT_SDK_AUTH_TOKEN".into(), token.to_owned()));
            args.extend(["--auth-token-env".into(), "COPILOT_SDK_AUTH_TOKEN".into()]);
        }
        args.extend(HEADLESS_ARGS.iter().map(|arg| (*arg).to_owned()));
        let command = launch.command.clone();
        let options = CopilotSpawnOptions { command, args, cwd: None, env: Some(env) };
        Self::connect(options, None, entra_client_id, hear).await
    }

    /// Start the CLI in a WSL distribution, signed in as this computer's is.
    pub async fn start_in(settings: &CliSettings, wsl: Arc<WslAgent>) -> Result<Self, String> {
        let options = settings.start_in(&wsl, &HashMap::new()).await?;
        Self::connect(options, Some(wsl), Some(MICROSOFT_CLIENT_ID), |_| ()).await
    }

    async fn connect(
        options: CopilotSpawnOptions,
        wsl: Option<Arc<WslAgent>>,
        entra_client_id: Option<&str>,
        hear: impl Fn(&str) + Send + Sync + 'static,
    ) -> Result<Self, String> {
        let (ended, closed) = watch::channel(false);
        let conn = Conn::start(options, wsl, move |lines| {
            for line in &lines {
                if line["kind"] == "closed" {
                    let _ = ended.send(true);
                } else if line["method"] == "session.event" {
                    hear(line["params"].as_str().unwrap_or_default());
                }
            }
        })
        .await?;
        let cli = Self { conn, closed };
        let mut connect = json!({ "supportedTaskKinds": ["agent", "client", "shell"] });
        if let Some(client_id) = entra_client_id {
            connect["entra"] = json!({ "clientId": client_id });
        }
        let refused = match cli.call("connect", &connect.to_string()).await {
            Ok(answer) => match answer.prop("protocolVersion") {
                Js::Num(PROTOCOL_VERSION) => return Ok(cli),
                version => format!(
                    "Copilot CLI speaks protocol {}; CoC needs {PROTOCOL_VERSION}",
                    version.js_string()
                ),
            },
            Err(error) => error,
        };
        cli.conn.dispose().await;
        Err(refused)
    }

    pub fn conn(&self) -> &Arc<Conn> {
        &self.conn
    }

    pub fn is_running(&self) -> bool {
        !*self.closed.borrow()
    }

    /// Call `method` with `params`, JSON text.
    pub async fn call(&self, method: &str, params: &str) -> Result<Js, String> {
        let gone = || format!("Copilot CLI is not running ({method})");
        let answer = self.conn.request(method, params).ok_or_else(gone)?;
        let answer = timeout(CALL_TIMEOUT, answer).await.map_err(|_| {
            format!("Copilot CLI did not answer {method} within {} s", CALL_TIMEOUT.as_secs())
        })?;
        let answer = answer.map_err(|_| gone())??;
        Js::parse(&answer).ok_or_else(|| format!("Copilot CLI answered {method} without JSON"))
    }

    /// Ask the CLI to end, which lets it save its state, and kill it if it
    /// lingers.
    pub async fn stop(mut self) {
        if let Some(answer) = self.conn.request("runtime.shutdown", "{}") {
            let _ = timeout(SHUTDOWN_TIMEOUT, answer).await;
            self.conn.end_input();
            let _ = timeout(SHUTDOWN_TIMEOUT, self.closed.wait_for(|closed| *closed)).await;
        }
        self.conn.dispose().await;
    }
}

/// The token the CLI stored for the account it selected, when the CLI needs to
/// be told. A config that is there but can't be read is an error, so CoC never
/// slips over to another account.
async fn stored_token(launch: &Launch) -> Result<Option<String>, String> {
    let env = launch.env();
    let value = |name: &str| {
        env.iter().find(|(key, value)| key == name && !value.is_empty()).map(|(_, value)| value)
    };
    let in_process = value("COPILOT_SDK_DEFAULT_CONNECTION")
        .is_some_and(|connection| connection.eq_ignore_ascii_case("inprocess"));
    if in_process || TOKEN_VARIABLES.iter().any(|name| value(name).is_some()) {
        return Ok(None);
    }
    let home = coc_base::paths::home_dir().unwrap_or_default();
    let folder = match value("COPILOT_HOME") {
        Some(folder) => home.join(folder),
        None => home.join(".copilot"),
    };
    let config = folder.join("config.json");
    if !config.exists() {
        return Ok(None);
    }
    // One retry: a CLI that just updated itself can fail its first start.
    let auth = match probe(launch).await {
        Ok(auth) => auth,
        Err(_) => probe(launch)
            .await
            .map_err(|_| "Copilot runtime authentication discovery failed.".to_owned())?,
    };
    let auth = auth.prop("authInfo");
    if auth.truthy() && auth.prop("type") != Js::str("gh-cli") {
        return Ok(None);
    }
    read_config(&config)
}

fn read_config(config: &Path) -> Result<Option<String>, String> {
    read_stored_token(config).map_err(|_| BAD_CONFIG.to_owned())
}

/// Who the CLI says is signed in.
async fn probe(launch: &Launch) -> Result<Js, String> {
    let launch = launch.clone();
    // On its own task: a CLI that is slow to answer is still ended in order.
    let mut asked = tokio::spawn(async move {
        let cli = CopilotCli::open(&launch, None, None, |_| ()).await?;
        let auth = cli.call("account.getCurrentAuth", "{}").await;
        cli.stop().await;
        auth
    });
    match timeout(PROBE_TIMEOUT, &mut asked).await {
        Ok(auth) => auth.map_err(|error| error.to_string())?,
        Err(_) => {
            asked.abort();
            Err("the Copilot CLI did not answer in time".to_owned())
        }
    }
}
