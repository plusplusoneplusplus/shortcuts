//! One text to Copilot's model and its text back, with no tools and no chat:
//! coc's `CopilotSDKService.transform`, while this process starts the agents'
//! tools itself (`agent_catalog`). For the small jobs a server does with a fixed
//! model, such as decisions (`decisions`) and dictation fixes (`voice`).
//!
//! `copilot.transformTransport` in the config picks the way, and Node says which
//! it started with (without Node, [`crate::own_providers`]): `sdk` runs one turn
//! of the Copilot CLI ([`OneShots`]), `direct` sends the text to Copilot's own
//! endpoint ([`coc_native_core::copilot_http`]) with the account the CLI is
//! signed in to. That token is read here and stays here. Neither way falls back
//! to the other.
//! A picture always goes to the CLI, because the endpoint takes only text.

use std::sync::Arc;
use std::time::Duration;

use auth::github::{
    read_credential, CopilotAccountSelection, GitHubCredentialOptions, GitHubCredentialSource,
};
use auth::ErrorCode;
use coc_native_core::copilot_http::{Client, Code, Credential, DirectError};
use coc_native_core::ralph::json::Js;
use serde::Deserialize;
use serde_json::{json, Value};
use tokio::time::{timeout_at, Instant};
use tokio_util::sync::CancellationToken;

use crate::agent_catalog::Launch;
use crate::one_shot::{OneShots, Question, COPILOT_BACKSTOP};
use crate::rpc::{self, Upstream};

/// Node's `copilot-transform` query (coc's `front-agent-providers.ts`).
const QUERY: &str = "copilot-transform";
/// Settings of a CLI that has another model server than Copilot's.
const OTHER_SERVER: [&str; 4] = [
    "COPILOT_PROVIDER_BASE_URL",
    "COPILOT_PROVIDER_API_KEY",
    "COPILOT_PROVIDER_TYPE",
    "COPILOT_OFFLINE",
];

pub(crate) struct Transform {
    pub prompt: String,
    pub model: String,
    /// Where the CLI works; the endpoint has no use for it.
    pub folder: Option<String>,
    pub limit: Duration,
}

#[derive(Debug, Default)]
pub(crate) struct Transformed {
    pub text: String,
    /// The model that answered, when that is known.
    pub model: Option<String>,
    /// `{ inputTokens, outputTokens, totalTokens }`, as far as known.
    pub usage: Js,
}

#[derive(Debug)]
pub(crate) enum Failure {
    /// Copilot can't be asked at all.
    Unavailable {
        error: Option<String>,
        code: Option<String>,
    },
    TimedOut,
    Failed {
        error: String,
        code: Option<String>,
        request: Option<String>,
        sent: Option<bool>,
    },
}

impl std::fmt::Display for Failure {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Unavailable { error, .. } => {
                write!(f, "Copilot is unavailable: {}", error.as_deref().unwrap_or("unknown"))
            }
            Self::TimedOut => f.write_str("no answer in time"),
            Self::Failed { error, .. } => f.write_str(error),
        }
    }
}

#[derive(Deserialize)]
#[serde(tag = "transport", rename_all = "lowercase")]
enum Transport {
    Sdk { launch: Box<Launch> },
    Direct,
}

fn name(code: Code) -> Option<String> {
    json!(code).as_str().map(str::to_owned)
}

impl From<DirectError> for Failure {
    fn from(error: DirectError) -> Self {
        Self::Failed {
            code: name(error.code),
            request: error.request_id,
            sent: Some(error.inference_dispatched),
            error: error.message,
        }
    }
}

fn failed(error: String) -> Failure {
    Failure::Failed { error, code: None, request: None, sent: None }
}

/// The way to ask; `cli` for a question that only the CLI takes.
async fn transport(node: &Upstream, cli: bool, deadline: Instant) -> Result<Transport, Failure> {
    timeout_at(deadline, rpc::query_as(node, QUERY, &json!({ "cli": cli })))
        .await
        .map_err(|_| Failure::TimedOut)?
        .map_err(|error| failed(format!("the CoC server did not say how to ask Copilot: {error}")))
}

/// How to start the CLI.
async fn cli(node: &Upstream, deadline: Instant) -> Result<Box<Launch>, Failure> {
    match transport(node, true, deadline).await? {
        Transport::Sdk { launch } => Ok(launch),
        Transport::Direct => {
            Err(failed("the CoC server did not say how to start Copilot".to_owned()))
        }
    }
}

fn unavailable(error: DirectError) -> Failure {
    Failure::Unavailable { code: name(error.code), error: Some(error.message) }
}

/// Runs the transforms. The endpoint's client keeps its list of models.
#[derive(Clone)]
pub struct Transforms {
    shots: OneShots,
    http: Result<Arc<Client>, String>,
}

impl Default for Transforms {
    fn default() -> Self {
        Self { shots: OneShots::default(), http: Client::new(None, false, None).map(Arc::new) }
    }
}

impl Transforms {
    /// The model's answer. Dropping the call stops the model, as the limit does.
    pub(crate) async fn run(
        &self,
        node: &Upstream,
        asked: Transform,
    ) -> Result<Transformed, Failure> {
        let deadline = Instant::now() + asked.limit;
        match transport(node, false, deadline).await? {
            Transport::Sdk { launch } => {
                let question = Question {
                    prompt: asked.prompt,
                    model: Some(asked.model),
                    folder: asked.folder,
                    ..Question::default()
                };
                self.with_cli(&launch, question, deadline).await
            }
            Transport::Direct => timeout_at(deadline, self.with_endpoint(asked))
                .await
                .unwrap_or(Err(Failure::TimedOut)),
        }
    }

    /// The answer of the CLI's own model, whatever `copilot.transformTransport` says.
    pub(crate) async fn run_with_default_model(
        &self,
        node: &Upstream,
        prompt: String,
        limit: Duration,
    ) -> Result<Transformed, Failure> {
        self.ask_cli(node, Question { prompt, ..Question::default() }, limit).await
    }

    /// The CLI's answer, whatever `copilot.transformTransport` says.
    pub(crate) async fn ask_cli(
        &self,
        node: &Upstream,
        question: Question,
        limit: Duration,
    ) -> Result<Transformed, Failure> {
        let deadline = Instant::now() + limit;
        let launch = cli(node, deadline).await?;
        self.with_cli(&launch, question, deadline).await
    }

    /// The answer about the picture in the file `path`, of the CLI's own model
    /// without a `model`.
    pub(crate) async fn run_with_picture(
        &self,
        node: &Upstream,
        prompt: String,
        model: Option<String>,
        path: &str,
        limit: Duration,
    ) -> Result<Transformed, Failure> {
        let picture = Js::obj(vec![
            ("type", Js::str("file")),
            ("path", Js::str(path)),
            ("displayName", Js::str("region-0.png")),
        ]);
        let attachments = Js::Arr(vec![picture]);
        let question = Question { prompt, model, attachments, ..Question::default() };
        self.ask_cli(node, question, limit).await
    }

    async fn with_cli(
        &self,
        launch: &Launch,
        question: Question,
        deadline: Instant,
    ) -> Result<Transformed, Failure> {
        if let Some(error) = &launch.error {
            return Err(Failure::Unavailable { error: Some(error.clone()), code: None });
        }
        let question = Question { limit: COPILOT_BACKSTOP, ..question };
        let reply = self.shots.ask_new_copilot(launch, &question, Js::Undef, deadline).await;
        let reply = reply.ok_or(Failure::TimedOut)?.map_err(|error| {
            failed(if error.is_empty() { "AI transform failed".to_owned() } else { error })
        })?;
        Ok(Transformed { text: reply.text, model: reply.model, usage: reply.usage })
    }

    async fn with_endpoint(&self, asked: Transform) -> Result<Transformed, Failure> {
        let config = |message: &str| DirectError::new(Code::ConfigInvalid, message);
        if OTHER_SERVER.iter().any(|name| std::env::var_os(name).is_some()) {
            return Err(unavailable(config(
                "Direct transforms are incompatible with BYOK or offline configuration.",
            )));
        }
        let http = self.http.as_ref().map_err(|error| unavailable(config(error)))?;
        let binding = http.binding(&Value::from(asked.model.as_str())).map_err(unavailable)?;
        // Dropping the call, at the limit too, cancels both requests.
        let cancel = CancellationToken::new();
        let _stop = cancel.clone().drop_guard();
        let credential = credential(&cancel).await.map_err(unavailable)?;
        http.check_credential_host(&credential.host).map_err(unavailable)?;
        let input = json!({
            "model": asked.model,
            "api": binding.api.as_str(),
            "messages": [{ "role": "user", "content": asked.prompt }],
        });
        let keys = ["model", "api", "messages"].map(str::to_owned);
        let prepared = http.prepare(&input.to_string(), &keys)?;
        let done = http.complete(&prepared, &credential, &cancel).await?;
        let done = done.ok_or(Failure::TimedOut)?;
        let usage = done.usage.token_usage.or(done.usage.token_counts);
        Ok(Transformed {
            text: done.text,
            model: Some(done.model),
            usage: usage.map_or(Js::Undef, |usage| Js::from_value(&usage)),
        })
    }
}

/// The account the Copilot CLI is signed in to, from its `config.json`.
async fn credential(cancel: &CancellationToken) -> Result<Credential, DirectError> {
    let missing = |message: &str| DirectError::new(Code::CredentialUnavailable, message);
    let unread = || missing("Selected Copilot credential could not be read.");
    let home = coc_base::paths::home_dir().ok_or_else(unread)?;
    let folder = match std::env::var_os("COPILOT_HOME").filter(|folder| !folder.is_empty()) {
        Some(folder) => home.join(folder),
        None => home.join(".copilot"),
    };
    let options = GitHubCredentialOptions {
        source: GitHubCredentialSource::CopilotCliConfig {
            config_path: folder.join("config.json"),
            account: CopilotAccountSelection::ActiveCliAccount,
        },
        timeout_ms: 10_000,
    };
    let read = read_credential(options, cancel).await.map_err(|error| match error.code {
        ErrorCode::TimedOut => {
            DirectError::new(Code::Timeout, "Copilot credential acquisition deadline expired.")
        }
        _ => unread(),
    })?;
    let token = read.token.expose();
    let known = ["gho_", "ghu_", "github_pat_"].iter().find_map(|kind| token.strip_prefix(kind));
    let word = |text: &str| {
        !text.is_empty() && text.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_')
    };
    if !known.is_some_and(word) {
        return Err(missing(
            "Selected Copilot credential is missing or has an unsupported token type.",
        ));
    }
    Ok(Credential {
        token: token.to_owned(),
        host: read.account.host.to_lowercase(),
        login: read.account.login,
        source: "cli-config".to_owned(),
    })
}
