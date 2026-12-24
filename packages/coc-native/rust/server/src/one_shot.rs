//! One question to a provider's model, outside any chat, while this process
//! starts the agents' tools itself (`agent_catalog`): `ExtensionService`'s
//! `QueryModel`, completing prompts (`prompt_completion`) and [`crate::transforms`]. It runs as a
//! chat's turn does ([`crate::copilot_run`], [`crate::codex_turns`],
//! [`crate::claude_run`]), set up as coc's agent services set up a
//! `sendMessage` with nothing but a prompt.
//!
//! One difference from Node: the time limit holds for Claude too.

use std::path::Path;
use std::sync::Arc;
use std::time::Duration;

use coc_native_core::codex::options::{APPROVAL_POLICY, SANDBOX_MODE};
use coc_native_core::codex::service::normalize_model;
use coc_native_core::codex::CodexAppServerSpawnOptions;
use coc_native_core::mcp_config::{self, McpSource};
use coc_native_core::ralph::json::Js;
use coc_native_core::transcripts::json::Json;
use serde_json::{json, Map, Value};
use tokio::sync::mpsc;
use tokio::time::{timeout, timeout_at, Instant};

use crate::agent_catalog::Launch;
use crate::claude_run::Runs;
use crate::codex_turns::CodexTurns;
use crate::copilot_cli::CopilotCli;
use crate::copilot_request::configured_servers;
use crate::copilot_run::{Run, Shared};
use crate::copilot_turns::Conn;
use crate::proxy_check::{self, Problem};

/// How long a Copilot turn that should have ended may take to say so.
pub(crate) const STUCK: Duration = Duration::from_secs(60);
/// How long a Copilot turn may go without a sign of life.
const IDLE: Duration = Duration::from_secs(60 * 60);
/// The limit of a Copilot question whose caller has a deadline of its own,
/// which comes first. A longer one makes the turn stream.
pub(crate) const COPILOT_BACKSTOP: Duration = Duration::from_secs(120);

#[derive(Clone, Default)]
pub(crate) struct Question {
    pub prompt: String,
    pub model: Option<String>,
    /// The chat mode it runs in; `None` for a caller that has none.
    pub mode: Option<&'static str>,
    /// Files for Copilot, as `session.send` takes them.
    pub attachments: Js,
    pub limit: Duration,
    /// It may use every tool, as nobody is there to allow one. `false` for one
    /// that only answers.
    pub work: bool,
    /// Where it runs.
    pub folder: Option<String>,
}

#[derive(Default)]
pub(crate) struct Reply {
    pub text: String,
    pub session_id: String,
    /// The model that answered; only Copilot says.
    pub model: Option<String>,
    /// Copilot's `{ inputTokens, outputTokens, totalTokens, … }`.
    pub usage: Js,
}

/// Runs the questions. Codex keeps one process while any of them runs.
#[derive(Clone, Default)]
pub(crate) struct OneShots {
    claude: Runs,
    codex: CodexTurns,
    copilot: Shared,
}

impl OneShots {
    /// The answer of `provider`, whose tool starts as `launch` says. Dropping
    /// the call stops the model.
    pub async fn ask(
        &self,
        provider: &str,
        launch: &Launch,
        question: &Question,
    ) -> Result<Reply, String> {
        if let Some(error) = &launch.error {
            return Err(error.clone());
        }
        let late = || format!("Request timed out after {}ms", question.limit.as_millis());
        let answer = async {
            match provider {
                "claude" => self.claude.ask(launch, question).await,
                "codex" => self.ask_codex(launch.codex(), &launch.proxy, question).await,
                other => Err(format!("{other} can't be asked here")),
            }
        };
        if provider != "copilot" {
            return timeout(question.limit, answer).await.unwrap_or_else(|_| Err(late()));
        }
        let servers = match question.folder.clone() {
            Some(folder) => folder_mcp_servers(folder).await,
            None => global_mcp_servers().await,
        };
        // The turn ends by the limit itself, in Node's words.
        let deadline = Instant::now() + question.limit + STUCK;
        let answer = self.ask_new_copilot(launch, question, servers, deadline).await;
        answer.unwrap_or_else(|| Err(late()))
    }

    /// [`Self::ask_copilot`] on a CLI of its own.
    pub async fn ask_new_copilot(
        &self,
        launch: &Launch,
        question: &Question,
        mcp_servers: Js,
        deadline: Instant,
    ) -> Option<Result<Reply, String>> {
        let cli = match timeout_at(deadline, CopilotCli::start(launch)).await.ok()? {
            Ok(cli) => cli,
            Err(error) => return Some(Err(error)),
        };
        let answer = self.ask_copilot(cli.conn(), question, mcp_servers, deadline).await;
        tokio::spawn(cli.stop());
        answer
    }

    /// The answer of a Copilot CLI that runs, with these MCP servers; `None`
    /// when there is none by `deadline`, which also stops the model. A turn that
    /// ends by the question's limit leaves the model working.
    pub async fn ask_copilot(
        &self,
        cli: &Arc<Conn>,
        question: &Question,
        mcp_servers: Js,
        deadline: Instant,
    ) -> Option<Result<Reply, String>> {
        let limit = Js::Num(question.limit.as_millis() as f64);
        let given = |text: Option<&str>| text.map_or(Js::Undef, Js::str);
        let request = Js::obj(vec![
            ("prompt", Js::str(&question.prompt)),
            ("model", given(question.model.as_deref())),
            ("mode", given(question.mode)),
            ("mcpServers", mcp_servers),
            ("workingDirectory", given(question.folder.as_deref())),
            ("attachments", question.attachments.clone()),
            ("timeoutMs", limit),
            ("idleTimeoutMs", Js::Num(question.limit.min(IDLE).as_millis() as f64)),
        ]);
        let allowed = if question.work { "approve-once" } else { "reject" };
        let (lines, mut told) = mpsc::unbounded_channel();
        let run = Run::new(cli, self.copilot.clone(), request, lines, None);
        // It ends the session in the CLI, also when nobody waits any more.
        tokio::spawn(Arc::clone(&run).drive());
        let result = async {
            while let Some(lines) = told.recv().await {
                for line in lines {
                    match line["kind"].as_str() {
                        // Every question is for a permission.
                        Some("ask") => run.answer(
                            line["id"].as_u64().unwrap_or_default(),
                            Ok(Js::obj(vec![("kind", Js::str(allowed))])),
                        ),
                        Some("done") => return line["result"].as_str().and_then(Js::parse),
                        _ => {}
                    }
                }
            }
            None
        };
        let Ok(result) = timeout_at(deadline, result).await else {
            run.cancel();
            return None;
        };
        let result = result.unwrap_or(Js::Null);
        let text = |key: &str| match result.prop(key) {
            Js::Str(text) => text,
            _ => String::new(),
        };
        Some(match result.prop("success").truthy() {
            true => Ok(Reply {
                text: text("response"),
                session_id: text("sessionId"),
                model: Some(text("effectiveModel")).filter(|model| !model.is_empty()),
                usage: result.prop("tokenUsage"),
            }),
            false => Err(text("error")),
        })
    }

    /// The answer of a Codex process that starts with `spawn`, unless a
    /// question before it still keeps one. Its requests go to `proxy`, if any.
    pub async fn ask_codex(
        &self,
        spawn: CodexAppServerSpawnOptions,
        proxy: &str,
        question: &Question,
    ) -> Result<Reply, String> {
        if !proxy.is_empty() {
            proxy_check::check(proxy).await.map_err(Problem::into_text)?;
        }
        let env: Map<String, Value> =
            spawn.env.into_iter().flatten().map(|(key, value)| (key, value.into())).collect();
        let turn = json!({
            "client": "questions",
            "idleClose": true,
            "run": uuid::Uuid::new_v4().to_string(),
            "spawn": { "command": spawn.command, "prefixArgs": spawn.prefix_args, "env": env },
            "options": {
                "model": normalize_model(question.model.as_deref()),
                "sandboxMode": SANDBOX_MODE,
                "approvalPolicy": APPROVAL_POLICY,
                "workingDirectory": question.folder,
            },
            "inputJson": json!(question.prompt).to_string(),
        });
        // Dropping the lines cancels the turn.
        let mut lines = self.codex.run(turn).await.map_err(|error| error.message)?;
        let mut session_id = String::new();
        while let Some(line) = lines.recv().await {
            let text = |key: &str| line[key].as_str().unwrap_or_default().to_owned();
            match line["kind"].as_str() {
                Some("sessionId") => session_id = text("text"),
                Some("done") => {
                    return Ok(Reply { text: text("response"), session_id, ..Reply::default() })
                }
                Some("error") => return Err(text("message")),
                _ => {}
            }
        }
        Err("Codex ended without a result".to_owned())
    }
}

/// The MCP servers of a session in `folder`, if there are any.
async fn folder_mcp_servers(folder: String) -> Js {
    let home = coc_base::paths::home_dir().unwrap_or_default();
    let servers = tokio::task::spawn_blocking(move || configured_servers(&folder, &home)).await;
    match servers {
        Ok(servers) if !servers.is_empty() => Js::from_value(&Value::Object(servers)),
        _ => Js::Undef,
    }
}

/// The MCP servers of the user's `~/.copilot/mcp-config.json`, if there are any.
async fn global_mcp_servers() -> Js {
    let Some(home) = coc_base::paths::home_dir() else { return Js::Undef };
    let read = tokio::task::spawn_blocking(move || {
        let path = Path::new(&home).join(".copilot").join("mcp-config.json");
        mcp_config::load_file(&path.to_string_lossy(), McpSource::Global)
    });
    let Ok(config) = read.await else { return Js::Undef };
    if let Some(error) = &config.error {
        eprintln!("[coc-server] {error}");
    }
    if config.servers.is_empty() {
        return Js::Undef;
    }
    Js::parse(&Json::Obj(config.servers).stringify()).unwrap_or(Js::Undef)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn codex_is_not_started_when_its_proxy_does_not_answer() {
        let ask = |proxy: &str| {
            let launch = Launch {
                command: "/no/such/codex".into(),
                proxy: proxy.into(),
                ..Launch::default()
            };
            async move {
                let limit = Duration::from_secs(20);
                let question = Question { prompt: "hi".into(), limit, ..Question::default() };
                OneShots::default().ask("codex", &launch, &question).await.err().unwrap()
            }
        };
        let error = ask("http://127.0.0.1:9").await;
        assert_eq!(
            error,
            "Nothing answered at http://127.0.0.1:9. Check that the proxy is running."
        );
        assert!(ask("").await.contains("/no/such/codex"));
    }
}
