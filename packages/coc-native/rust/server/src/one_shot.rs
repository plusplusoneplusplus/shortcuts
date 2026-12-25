//! One question to a provider's model, outside any chat, while this process
//! starts the agents' tools itself (`agent_catalog`): `ExtensionService`'s
//! `QueryModel`, completing prompts (`prompt_completion`) and [`crate::transforms`]. It runs as a
//! chat's turn does ([`crate::copilot_run`], [`crate::codex_turns`],
//! [`crate::claude_run`]), set up as coc's agent services set up a
//! `sendMessage` with nothing but a prompt.
//!
//! One difference from Node: the time limit holds for Claude too.

use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use coc_native_core::codex::client::INTERRUPT_GRACE;
use coc_native_core::codex::options::{
    read_only_config, text_only_config, turn_input, APPROVAL_POLICY, SANDBOX_MODE,
};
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
use crate::own_answers::temp_dir;
use crate::proxy_check;

/// How long a Copilot turn that should have ended may take to say so.
pub(crate) const STUCK: Duration = Duration::from_secs(60);
/// How much longer than the client's own grace a stopped Codex turn may take
/// to end before the answer stops waiting for it.
const STOP_SLACK: Duration = Duration::from_secs(1);
/// How long a Copilot turn may go without a sign of life.
const IDLE: Duration = Duration::from_secs(60 * 60);
/// The limit of a Copilot question whose caller has a deadline of its own,
/// which comes first. A longer one makes the turn stream.
pub(crate) const COPILOT_BACKSTOP: Duration = Duration::from_secs(120);

/// The system prompt of a [`Question::text_only`] (`TEXT_ONLY_SYSTEM_PROMPT`).
pub(crate) const TEXT_ONLY_INSTRUCTIONS: &str =
    "Reply with exactly the text the request asks for, and nothing else.";

/// Copilot's tools that only read files.
const COPILOT_READS: [&str; 4] = ["view", "grep", "rg", "glob"];

#[derive(Clone, Default)]
pub struct Question {
    pub prompt: String,
    /// In place of the agent's own system prompt. Copilot and Claude then have
    /// no tools at all; Codex gets the text in front of the prompt and keeps
    /// its own, as with Node.
    pub instructions: Option<String>,
    pub model: Option<String>,
    pub effort: Option<String>,
    /// The chat mode it runs in; `None` for a caller that has none.
    pub mode: Option<&'static str>,
    /// Files for Copilot, as `session.send` takes them.
    pub attachments: Js,
    pub limit: Duration,
    /// It may use every tool, as nobody is there to allow one. `false` for one
    /// that only answers.
    pub work: bool,
    /// One text answer, with nothing to run, load or save: what coc's agent
    /// services call `textOnly`. It runs in the temp folder. Claude has no
    /// tools then and Codex cannot change anything; Copilot is refused every
    /// tool anyway.
    pub text_only: bool,
    /// It may only read files, in its `folder`, without the user's MCP servers,
    /// hooks and the web. Codex can read other files too.
    pub only_reads: bool,
    /// Where it runs.
    pub folder: Option<String>,
    /// Added to the environment of Claude and Codex: a chat's saved
    /// environment, which can carry its provider's credentials.
    pub environment: Option<Map<String, Value>>,
}

#[derive(Default)]
pub struct Reply {
    pub text: String,
    pub session_id: String,
    /// The model that answered; only Copilot says.
    pub model: Option<String>,
    /// `{ inputTokens, outputTokens, totalTokens, … }`.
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
                other => Err(format!("{other} can't be asked here")),
            }
        };
        if provider == "codex" {
            return self.ask_codex(launch.codex(), &launch.proxy, question).await;
        }
        if provider != "copilot" {
            return timeout(question.limit, answer).await.unwrap_or_else(|_| Err(late()));
        }
        let servers = match question.folder.clone() {
            _ if question.only_reads => Js::obj(Vec::new()),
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
        let (system, tools, mcp_servers) = match &question.instructions {
            Some(text) => {
                let system = vec![("mode", Js::str("replace")), ("content", Js::str(text))];
                (Js::obj(system), Js::Arr(Vec::new()), Js::obj(Vec::new()))
            }
            None if question.only_reads => {
                (Js::Undef, Js::Arr(COPILOT_READS.map(Js::str).into()), mcp_servers)
            }
            None => (Js::Undef, Js::Undef, mcp_servers),
        };
        let request = Js::obj(vec![
            ("prompt", Js::str(&question.prompt)),
            ("systemMessage", system),
            ("availableTools", tools),
            ("model", given(question.model.as_deref())),
            ("reasoningEffort", given(question.effort.as_deref())),
            ("mode", given(question.mode)),
            ("mcpServers", mcp_servers),
            ("workingDirectory", given(question.folder.as_deref())),
            ("attachments", question.attachments.clone()),
            ("timeoutMs", limit),
            ("idleTimeoutMs", Js::Num(question.limit.min(IDLE).as_millis() as f64)),
        ]);
        let folder = question.folder.as_deref().filter(|_| question.only_reads);
        let allowed = |asked: &str| match question.work || folder.is_some_and(|f| reads(asked, f)) {
            true => "approve-once",
            false => "reject",
        };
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
                            Ok(Js::obj(vec![(
                                "kind",
                                Js::str(allowed(line["payload"].as_str().unwrap_or_default())),
                            )])),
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
    /// A turn past the question's limit is interrupted, and the answer waits
    /// for it to end, as Node's does: the model has been told to stop by then.
    pub async fn ask_codex(
        &self,
        spawn: CodexAppServerSpawnOptions,
        proxy: &str,
        question: &Question,
    ) -> Result<Reply, String> {
        let late = || format!("Request timed out after {}ms", question.limit.as_millis());
        let deadline = Instant::now() + question.limit;
        if !proxy.is_empty() {
            let checked = timeout_at(deadline, proxy_check::check(proxy)).await;
            checked.map_err(|_| late())?.map_err(|problem| problem.into_text())?;
        }
        let env: Map<String, Value> =
            spawn.env.into_iter().flatten().map(|(key, value)| (key, value.into())).collect();
        let run = uuid::Uuid::new_v4().to_string();
        let input = turn_input(&question.prompt, question.instructions.as_deref(), &[]);
        // The threads of a client have one config.
        let client = match question {
            Question { text_only: true, .. } => "text-only",
            Question { only_reads: true, .. } => "reads",
            _ => "questions",
        };
        let limited = client != "questions";
        let mut config = Value::Null;
        if limited {
            let own = tokio::task::spawn_blocking(codex_toml).await.unwrap()?;
            let limits = if question.text_only { text_only_config } else { read_only_config };
            config = limits(&own).to_json().into();
        }
        let mut turn = json!({
            "client": client,
            "threadConfig": config,
            "idleClose": true,
            "run": run,
            "spawn": { "command": spawn.command, "prefixArgs": spawn.prefix_args, "env": env },
            "options": {
                "model": normalize_model(question.model.as_deref()),
                "modelReasoningEffort": question.effort,
                "sandboxMode": if limited { "read-only" } else { SANDBOX_MODE },
                "approvalPolicy": APPROVAL_POLICY,
                "workingDirectory": question.folder,
            },
            "inputJson": json!(input.text).to_string(),
        });
        if question.text_only {
            let options = &mut turn["options"];
            options["workingDirectory"] = temp_dir().into();
            options["baseInstructions"] = TEXT_ONLY_INSTRUCTIONS.into();
            options["ephemeral"] = true.into();
        }
        // Starting it only hands it to the client. Dropping the lines cancels
        // the turn too, but without waiting for it.
        let mut lines = match self.codex.run(turn).await {
            Ok(lines) => lines,
            Err(error) => return Err(error.message),
        };
        let mut session_id = String::new();
        let answer = async {
            while let Some(line) = lines.recv().await {
                let text = |key: &str| line[key].as_str().unwrap_or_default().to_owned();
                match line["kind"].as_str() {
                    Some("sessionId") => session_id = text("text"),
                    Some("done") => {
                        let usage = line["tokenUsage"].as_str().and_then(Js::parse);
                        return Ok(Reply {
                            text: text("response"),
                            session_id,
                            usage: usage.unwrap_or(Js::Undef),
                            ..Reply::default()
                        });
                    }
                    Some("error") => return Err(text("message")),
                    _ => {}
                }
            }
            Err("Codex ended without a result".to_owned())
        };
        if let Ok(answer) = timeout_at(deadline, answer).await {
            return answer;
        }
        // The client gives an interrupted turn INTERRUPT_GRACE to end, then
        // ends it itself.
        self.codex.stop(&run);
        let ended = async { while lines.recv().await.is_some() {} };
        let _ = timeout(INTERRUPT_GRACE + STOP_SLACK, ended).await;
        Err(late())
    }
}

/// Whether a Copilot permission request is for reading in `folder`.
fn reads(asked: &str, folder: &str) -> bool {
    let Ok(asked) = serde_json::from_str::<Value>(asked) else { return false };
    let path = asked["path"].as_str().map(|path| Path::new(folder).join(path));
    let inside = path.and_then(|path| Some((path.canonicalize().ok()?, folder)));
    let inside =
        inside.and_then(|(path, folder)| Some((path, Path::new(folder).canonicalize().ok()?)));
    asked["kind"] == "read" && inside.is_some_and(|(path, folder)| path.starts_with(folder))
}

/// The user's `config.toml`, empty without one: a thread's config goes over it,
/// and its MCP servers have to be named to turn them off.
fn codex_toml() -> Result<String, String> {
    let home = std::env::var_os("CODEX_HOME").filter(|home| !home.is_empty()).map(PathBuf::from);
    let home = home.or_else(|| Some(Path::new(&coc_base::paths::home_dir()?).join(".codex")));
    let file = home.ok_or("the home folder is not known")?.join("config.toml");
    match std::fs::read_to_string(&file) {
        Ok(own) => Ok(own),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(String::new()),
        Err(error) => Err(format!("{}: {error}", file.display())),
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
    use std::collections::HashMap;
    use std::process::Command;

    use super::*;

    fn node() -> Option<String> {
        let node = std::env::var("NODE").unwrap_or_else(|_| "node".into());
        let ran = Command::new(&node).arg("--version").output().ok();
        ran.filter(|output| output.status.success()).map(|_| node)
    }

    #[test]
    fn a_question_that_only_reads_stays_in_its_folder() {
        let folder = tempfile::tempdir().unwrap();
        let inside = folder.path().join("in");
        std::fs::create_dir(&inside).unwrap();
        std::fs::write(inside.join("a.ts"), "").unwrap();
        std::fs::write(folder.path().join("b.ts"), "").unwrap();
        let at = inside.to_str().unwrap();
        let asks =
            |kind: &str, path: &str| reads(&json!({ "kind": kind, "path": path }).to_string(), at);
        assert!(asks("read", "a.ts") && asks("read", inside.join("a.ts").to_str().unwrap()));
        assert!(asks("read", at) && asks("read", "."));
        assert!(!asks("write", "a.ts"));
        assert!(!asks("read", "../b.ts") && !asks("read", folder.path().to_str().unwrap()));
        assert!(!asks("read", "missing.ts"));
        assert!(!reads(r#"{"kind":"read"}"#, at) && !reads("", at));
    }

    #[tokio::test]
    async fn a_codex_question_past_its_limit_has_told_the_model_to_stop_by_its_answer() {
        let Some(node) = node() else { return eprintln!("skipped: node not found") };
        let data = tempfile::tempdir().unwrap();
        let script = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../core/tests/fixtures/codex_client/fake-app-server.mjs");
        let log = data.path().join("codex.log");
        let launch = Launch {
            command: node,
            args: vec![script.to_string_lossy().into_owned()],
            set: HashMap::from([("FAKE_CODEX_LOG".into(), log.to_string_lossy().into_owned())]),
            ..Launch::default()
        };
        let question = Question {
            prompt: "please wait".into(),
            limit: Duration::from_millis(1500),
            ..Question::default()
        };
        let answer = OneShots::default().ask("codex", &launch, &question).await;
        assert_eq!(answer.err().as_deref(), Some("Request timed out after 1500ms"));
        // Read the moment the answer is there: the model was told before it.
        let told = std::fs::read_to_string(&log).unwrap();
        let methods: Vec<&str> = told.lines().map(|line| line.split(' ').next().unwrap()).collect();
        assert_eq!(
            methods,
            ["spawn", "initialize", "initialized", "thread/start", "turn/start", "turn/interrupt"]
        );
    }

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
