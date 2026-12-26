//! Whole turns of the three providers inside a WSL distribution, which a
//! script plays: it takes `wsl.exe`'s arguments and starts the program on this
//! computer with only the variables `WSLENV` names. The CLIs are the scripted
//! ones. Linux only: stopping reads `/proc`.
#![cfg(target_os = "linux")]

mod common;

use std::collections::HashMap;
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use async_trait::async_trait;
use base64::prelude::{Engine, BASE64_STANDARD};
use coc_native_core::ralph::json::Js;
use coc_native_core::store::process_ops::insert_process_json;
use coc_server::chat_database::ChatDatabase;
use coc_server::chat_turns::{
    Ask, CocTools, Compaction, Links, McpTokens, Prepared, Prompt, Provider, Reply, Settings,
};
use coc_server::claude_turns::ClaudeTurns;
use coc_server::codex_provider::{CodexLaunch, CodexProvider};
use coc_server::copilot_clis::{CliSettings, CopilotClis};
use coc_server::copilot_provider::CopilotProvider;
use coc_server::sandbox_wsl::SandboxWsl;
use coc_server::turn_guard::{Approvals, Guard};
use coc_server::turns::Turn;
use coc_server::wsl_agent::{WslAgents, WslSettings};
use common::{node_answering, NodeAnswer};
use serde_json::{json, Value};
use sha2::{Digest, Sha512};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::sync::mpsc;
use tokio_util::sync::CancellationToken;

const WAIT: Duration = Duration::from_secs(60);

/// `wsl.exe -d <distro> --cd <folder> --exec <program>…`.
const WSL: &str = include_str!("common/wsl.sh");

/// The CLI in the distribution: notes its folder, environment and arguments,
/// leaves a process behind that is not its child, and is the scripted CLI.
const CLI: &str = r#"#!/bin/sh
{ pwd; env; } > '<root>/<name>.env'
(setsid sh -c 'echo $$ > "<root>/<name>.left"; exec sleep 300' >/dev/null 2>&1 &)
while [ ! -s '<root>/<name>.left' ]; do sleep 0.01; done
export <log>='<root>/<name>.log' FAKE_LOG_PARAMS=1
exec '<node>' '<script>' "$@"
"#;

const TOKEN: &str = "gho_signedIn";

struct NoTokens;

#[async_trait]
impl McpTokens for NoTokens {
    async fn answer(&self, _: &Value) -> Result<Value, String> {
        Err("none".into())
    }
}

fn node() -> Option<String> {
    let found = std::process::Command::new("sh").args(["-c", "command -v node"]).output().ok()?;
    let path = String::from_utf8(found.stdout).ok()?.trim().to_owned();
    (!path.is_empty()).then_some(path)
}

macro_rules! distro {
    () => {
        match node() {
            Some(node) => Distro::new(node).await,
            None => return eprintln!("skipped: node not found"),
        }
    };
}

fn script(path: &Path, text: &str) {
    std::fs::create_dir_all(path.parent().unwrap()).unwrap();
    coc_base::programs::write_program(path, text).unwrap();
}

struct Distro {
    dir: tempfile::TempDir,
    node: String,
    chats: ChatDatabase,
    wsl: WslAgents,
    upstream: coc_server::rpc::Upstream,
    env: HashMap<String, String>,
}

impl Distro {
    async fn new(node: String) -> Self {
        Self::with_env(node, &[]).await
    }

    async fn with_env(node: String, extra: &[(&str, &str)]) -> Self {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        for folder in ["app", "home", "windows"] {
            std::fs::create_dir(root.join(folder)).unwrap();
        }
        script(&root.join("wsl.exe"), &WSL.replace("<root>", root.to_str().unwrap()));
        let mut env = HashMap::from([
            ("PATH".to_owned(), std::env::var("PATH").unwrap()),
            ("SystemRoot".to_owned(), "C:\\Windows".to_owned()),
            ("SERVER_ONLY".to_owned(), "1".to_owned()),
        ]);
        env.extend(extra.iter().map(|(name, value)| ((*name).to_owned(), (*value).to_owned())));
        let wsl = WslAgents::new(WslSettings {
            program: Some(root.join("wsl.exe").to_string_lossy().into_owned()),
            bridge: PathBuf::from(env!("CARGO_BIN_EXE_coc-server")),
            home: root.join("windows"),
            env: env.clone(),
        });
        let claude = json!({
            "command": "/not/this", "sdkVersion": "1", "baseUrl": "", "cocHome": "/none",
        });
        let agent = NodeAnswer::reply(|body| {
            let body: Value = serde_json::from_str(body).unwrap();
            let folder = body["folder"].as_str().unwrap();
            let sandbox = folder.starts_with(r"\\wsl$\Test") && !folder.contains("other");
            json!({ "result": if sandbox { json!({ "version": "1.0.0" }) } else { json!({}) } })
                .to_string()
        });
        let (upstream, _) =
            node_answering([("claude-cli", claude.into()), ("wsl-agent", agent)]).await;
        wsl.connect(&upstream);
        let chats = ChatDatabase::default();
        chats.open(root.to_str().unwrap()).unwrap();
        let chat = json!({
            "id": "c", "type": "chat", "promptPreview": "Hi", "fullPrompt": "Hi",
            "status": "running", "startTime": "2026-01-01T00:00:00.000Z",
            "metadata": { "workspaceId": "r" },
        });
        insert_process_json(&chats.get().unwrap(), &chat.to_string(), "[]").unwrap();
        Self { dir, node, chats, wsl, upstream, env }
    }

    fn path(&self, name: &str) -> PathBuf {
        self.dir.path().join(name)
    }

    fn read(&self, name: &str) -> String {
        std::fs::read_to_string(self.path(name)).unwrap_or_default()
    }

    /// The folder of the chat, as Windows names it.
    fn folder(&self) -> String {
        format!(r"\\wsl$\Test{}", self.path("app").to_str().unwrap().replace('/', "\\"))
    }

    /// Install the CLI `name`, which is the scripted one at `source`.
    fn install(&self, name: &str, program: &str, log: &str, source: &str) {
        let source = Path::new(env!("CARGO_MANIFEST_DIR")).join(source);
        let text = CLI
            .replace("<root>", self.dir.path().to_str().unwrap())
            .replace("<name>", name)
            .replace("<log>", log)
            .replace("<node>", &self.node)
            .replace("<script>", source.canonicalize().unwrap().to_str().unwrap());
        script(&self.path("home/.coc/agents").join(program), &text);
    }

    fn claude(&self) -> impl Provider + Clone {
        self.install(
            "claude",
            "anthropic-ai-claude-agent-sdk-linux-x64@1.0.0/claude",
            "FAKE_CLAUDE_LOG",
            "../../../coc/test/fixtures/claude-remote/fake-claude.cjs",
        );
        let turns = ClaudeTurns::writing_to(Some(self.chats.clone()));
        turns.provider(self.upstream.clone(), self.wsl.clone())
    }

    fn codex(&self) -> impl Provider + Clone {
        self.install(
            "codex",
            "openai-codex@1.0.0-linux-x64/vendor/x86_64-unknown-linux-musl/bin/codex",
            "FAKE_CODEX_LOG",
            "../core/tests/fixtures/codex_client/fake-app-server.mjs",
        );
        let launch = CodexLaunch {
            start_dir: self.path("none"),
            program: None,
            home: self.path("windows"),
            env: self.env.clone(),
        };
        CodexProvider::new(launch, self.chats.clone(), self.wsl.clone())
    }

    fn copilot(&self) -> impl Provider + Clone {
        let source = "../core/tests/fixtures/copilot/fake-cli.cjs";
        self.install(
            "copilot",
            "github-copilot-sdk-linux-x64@1.0.0/prebuilds/linux-x64/copilot-runtime",
            "FAKE_COPILOT_LOG",
            source,
        );
        let own = Path::new(env!("CARGO_MANIFEST_DIR")).join(source);
        let clis = CopilotClis::new(
            CliSettings {
                start_dir: self.path("none"),
                program: Some((self.node.clone(), vec![own.to_string_lossy().into_owned()])),
                home: self.path("windows"),
                env: self.env.clone(),
            },
            coc_server::warmth::Warmth::default(),
        );
        CopilotProvider::new(clis, self.chats.clone(), self.path("windows"), self.wsl.clone())
    }

    fn turn(&self, provider: &str, prompt: &str) -> Prepared {
        let turn = Turn {
            queue: 1,
            task_id: "t".into(),
            attempt: 1,
            process_id: "c".into(),
            repo_id: "r".into(),
            root_path: String::new(),
            task_type: "chat".into(),
            kind: "chat".into(),
            provider: provider.into(),
            timeout_ms: None,
            payload: json!({ "prompt": prompt }).to_string(),
            config: "{}".into(),
        };
        Prepared {
            ask: Ask::new(turn, json!({})).unwrap(),
            settings: Settings {
                provider: provider.into(),
                mode: "autopilot".into(),
                working_directory: self.folder(),
                additional_directories: vec![r"C:\more".into()],
                environment_variables: json!({ "OF_THE_CHAT": "C:\\own" }).as_object().cloned(),
                infinite_sessions: json!({ "enabled": true }),
                timeout_ms: 60_000.0,
                idle_timeout_ms: 60_000.0,
                approve_permissions: true,
                ..Settings::default()
            },
            prompt: Prompt {
                prompt: prompt.into(),
                system_message: Some(json!({ "mode": "append", "content": "Be kind." })),
                ..Prompt::default()
            },
            tools: Some(CocTools {
                url: "http://127.0.0.1:1/abc/mcp".into(),
                token: "secret".into(),
                names: vec!["ask_user".into()],
                overrides: Vec::new(),
            }),
        }
    }

    fn start(
        &self,
        provider: impl Provider + 'static,
        turn: Prepared,
    ) -> (CancellationToken, tokio::task::JoinHandle<Reply>) {
        self.chats.live_turns().begin("c");
        let (events, mut sent) = mpsc::unbounded_channel();
        let (steers, steered) = mpsc::unbounded_channel();
        let cancel = CancellationToken::new();
        let links = Links {
            events: events.clone(),
            steers: steered,
            cancel: cancel.clone(),
            guard: Guard {
                enabled: false,
                chat: "c".into(),
                approvals: Approvals::default(),
                approver: None,
                events,
                stop: cancel.clone(),
            },
            mcp_tokens: Arc::new(NoTokens),
        };
        let run = tokio::spawn(async move {
            let (_steers, reply) = (steers, provider.run(&turn, links).await);
            while sent.try_recv().is_ok() {}
            reply
        });
        (cancel, run)
    }

    async fn reply(&self, provider: impl Provider + 'static, turn: Prepared) -> Reply {
        let (_, run) = self.start(provider, turn);
        tokio::time::timeout(WAIT, run).await.expect("the turn ends").unwrap()
    }

    /// The CLI ran in the chat's folder, with what it needs of the environment
    /// and nothing else.
    fn assert_place(&self, name: &str) {
        let env = self.read(&format!("{name}.env"));
        let lines: Vec<&str> = env.lines().collect();
        assert_eq!(lines[0], self.path("app").to_str().unwrap());
        assert!(lines.contains(&"OF_THE_CHAT=/mnt/c/own"), "{env}");
        assert!(lines.iter().any(|line| line.starts_with("COC_WSL_RUN=")), "{env}");
        assert!(!env.contains("SERVER_ONLY") && !env.contains("SystemRoot"), "{env}");
        assert!(!self.read("calls").contains("secret"));
    }

    /// Whether the process the CLI left behind still runs.
    fn left_runs(&self, name: &str) -> bool {
        self.runs(&format!("{name}.left"))
    }

    /// Whether the process whose id is in the file still runs. One that ended
    /// stays a zombie where nothing waits for it, as in a container.
    fn runs(&self, file: &str) -> bool {
        let pid = self.read(file);
        let stat = std::fs::read_to_string(format!("/proc/{}/stat", pid.trim()));
        stat.is_ok_and(|stat| !stat.contains(") Z "))
    }

    async fn until(&self, what: &str, done: impl Fn() -> bool) {
        let wait = async {
            while !done() {
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        };
        tokio::time::timeout(WAIT, wait).await.unwrap_or_else(|_| panic!("{what}"));
    }
}

/// CoC's tools for an agent in WSL.
fn assert_bridge(server: &Value) {
    assert_eq!(server["command"], env!("CARGO_BIN_EXE_coc-server"));
    assert_eq!(server["args"], json!(["tool-bridge"]));
    assert_eq!(server["env"]["COC_LLM_TOOLS_ENDPOINT"], "http://127.0.0.1:1/abc");
    assert_eq!(server["env"]["COC_LLM_TOOLS_TOKEN"], "secret");
    assert!(server.get("url").is_none() && server.get("headers").is_none(), "{server}");
}

fn json_lines(text: &str) -> Vec<Value> {
    text.lines().filter_map(|line| serde_json::from_str(line).ok()).collect()
}

#[tokio::test]
async fn claude_runs_a_turn_there_and_leaves_what_it_started() {
    let distro = distro!();
    let claude = distro.claude();
    let reply = distro.reply(claude.clone(), distro.turn("claude", "stream please")).await;
    assert_eq!((reply.error.as_deref(), reply.text.as_str()), (None, "Hello there"));
    distro.assert_place("claude");
    let config = distro.path("windows/.claude");
    let env = distro.read("claude.env");
    assert!(env.contains(&format!("CLAUDE_CONFIG_DIR={}\n", config.display())), "{env}");
    let log = json_lines(&distro.read("claude.log"));
    let args: Vec<&str> =
        log[0]["params"].as_array().unwrap().iter().map(|arg| arg.as_str().unwrap()).collect();
    let after = |name: &str| args[args.iter().position(|arg| *arg == name).unwrap() + 1];
    assert!(args.contains(&"--add-dir=/mnt/c/more"), "{args:?}");
    let servers: Value = serde_json::from_str(after("--mcp-config")).unwrap();
    let tools = &servers["mcpServers"]["coc_llm_tools"];
    assert_bridge(tools);
    assert_eq!((&tools["type"], &tools["alwaysLoad"]), (&json!("stdio"), &json!(true)));
    let told = log.iter().map(Value::to_string).collect::<String>();
    assert!(told.contains("Be kind.") && told.contains("WSL distribution"), "{told}");
    // A turn that ended well ends nothing it left in the background.
    assert!(distro.left_runs("claude"));

    // A compaction runs there too.
    let compaction = Compaction {
        chat: "c".into(),
        session_id: "s".into(),
        working_directory: distro.folder(),
        instructions: None,
        codex_base_url: String::new(),
    };
    std::fs::remove_file(distro.path("claude.env")).unwrap();
    assert!(claude.compact(&compaction).await.is_ok());
    assert!(distro.read("claude.env").starts_with(distro.path("app").to_str().unwrap()));
}

#[tokio::test]
async fn stop_ends_the_agent_and_what_it_started() {
    let distro = distro!();
    let claude = distro.claude();
    let mut turn = distro.turn("claude", "hold on");
    turn.settings.keep_warm = true;
    turn.settings.pin_warm = true;
    let (cancel, run) = distro.start(claude.clone(), turn);
    distro.until("the prompt arrives", || distro.read("claude.log").contains("hold on")).await;
    assert!(distro.left_runs("claude"));
    cancel.cancel();
    let reply = tokio::time::timeout(WAIT, run).await.expect("the turn ends").unwrap();
    assert!(reply.error.is_some());
    // A stopped turn replies first; the runner then waits for its processes.
    tokio::time::timeout(WAIT, claude.work_ended("c")).await.expect("the processes end");
    assert!(!distro.left_runs("claude"));

    let codex = distro.codex();
    let (cancel, run) = distro.start(codex, distro.turn("codex", "wait"));
    distro.until("the turn starts", || distro.read("codex.log").contains("turn/start")).await;
    cancel.cancel();
    let reply = tokio::time::timeout(WAIT, run).await.expect("the turn ends").unwrap();
    assert!(reply.error.is_some());
    assert!(!distro.left_runs("codex"));
}

#[tokio::test]
async fn codex_runs_a_turn_there() {
    let distro = distro!();
    let codex = distro.codex();
    let mut turn = distro.turn("codex", "hello");
    let image = distro.path("app/a.png");
    std::fs::write(&image, b"\x89PNG\r\n\x1a\n0000").unwrap();
    turn.settings.attachments = vec![json!({ "type": "file", "path": image })];
    let reply = distro.reply(codex.clone(), turn).await;
    assert_eq!(reply.error, None);
    distro.assert_place("codex");
    let env = distro.read("codex.env");
    let home = distro.path("home/.coc/agents/codex-state");
    assert!(env.contains(&format!("CODEX_SQLITE_HOME={}\n", home.display())), "{env}");
    let log = distro.read("codex.log");
    assert!(log.contains(&format!("\"cwd\":\"{}\"", distro.path("app").display())), "{log}");
    assert!(log.contains("tool-bridge") && log.contains("enabled_tools"), "{log}");
    assert!(log.contains("Be kind.") && log.contains("WSL distribution"), "{log}");
    assert!(log.contains(image.to_str().unwrap()), "{log}");
    assert!(!distro.left_runs("codex"), "its process ended with the turn");

    let mut turn = distro.turn("codex", "hello");
    let missing = format!(r"{}\missing.png", distro.folder());
    turn.settings.attachments = vec![json!({ "type": "file", "path": missing })];
    let reply = distro.reply(codex, turn).await;
    assert!(reply.error.unwrap().starts_with("Cannot read WSL image attachment"));
}

#[tokio::test]
async fn copilot_runs_a_turn_there_signed_in_as_here() {
    let Some(node) = node() else { return eprintln!("skipped: node not found") };
    let signed_in = [("FAKE_COPILOT_AUTH", "user"), ("FAKE_COPILOT_TOKEN", TOKEN)];
    let distro = Distro::with_env(node.clone(), &signed_in).await;
    let copilot = distro.copilot();
    let mut turn = distro.turn("copilot", "hello");
    turn.settings.read_only_directories = vec![format!(r"{}\docs", distro.folder())];
    turn.settings.attachments =
        vec![json!({ "type": "file", "path": r"C:\notes.txt", "displayName": "notes" })];
    let reply = distro.reply(copilot.clone(), turn).await;
    assert_eq!(reply.error, None);
    distro.assert_place("copilot");
    assert!(distro.read("copilot.env").contains(&format!("COPILOT_SDK_AUTH_TOKEN={TOKEN}\n")));
    assert!(!distro.read("calls").contains(TOKEN));
    let log = json_lines(&distro.read("copilot.log"));
    let params = |method: &str| {
        let found = log.iter().find(|entry| entry["method"] == method);
        found.unwrap_or_else(|| panic!("no {method}: {log:?}"))["params"].clone()
    };
    let session = params("session.create");
    let app = distro.path("app");
    assert_eq!(session["workingDirectory"], app.to_str().unwrap());
    assert_bridge(&session["mcpServers"]["coc_llm_tools"]);
    let message = session["systemMessage"]["content"].as_str().unwrap();
    assert!(message.starts_with("Be kind.") && message.contains("WSL distribution"));
    let allowed: Vec<_> = log
        .iter()
        .filter(|entry| entry["method"] == "session.permissions.paths.add")
        .map(|entry| entry["params"]["path"].as_str().unwrap().to_owned())
        .collect();
    assert_eq!(allowed, ["/mnt/c/more".to_owned(), app.join("docs").display().to_string()]);
    assert_eq!(params("session.send")["attachments"][0]["path"], "/mnt/c/notes.txt");
    assert!(!distro.left_runs("copilot"), "its CLI ended with the turn");

    // A token of the environment goes along by itself.
    let distro = Distro::with_env(node.clone(), &[("GH_TOKEN", "gho_given")]).await;
    let reply = distro.reply(distro.copilot(), distro.turn("copilot", "hello")).await;
    assert_eq!(reply.error, None);
    let env = distro.read("copilot.env");
    assert!(env.contains("GH_TOKEN=gho_given\n") && !env.contains("COPILOT_SDK_AUTH_TOKEN"));

    // Without a sign-in nothing starts.
    let distro = Distro::new(node).await;
    let reply = distro.reply(distro.copilot(), distro.turn("copilot", "hello")).await;
    assert!(reply.error.unwrap().contains("Sign in with the Copilot CLI"));
    assert!(!distro.path("copilot.env").exists());
}

#[tokio::test]
async fn a_distribution_that_does_not_work_says_why_and_is_asked_again() {
    let distro = distro!();
    let claude = distro.claude();
    std::fs::write(distro.path("broken"), "").unwrap();
    let reply = distro.reply(claude.clone(), distro.turn("claude", "hi")).await;
    let error = reply.error.unwrap();
    assert_eq!(error, "WSL distribution \"Test\" could not start: it is broken");
    std::fs::remove_file(distro.path("broken")).unwrap();
    let reply = distro.reply(claude.clone(), distro.turn("claude", "hi")).await;
    assert_eq!(reply.error, None);

    // A folder there that is no sandbox has its CLI on this computer.
    let agent = distro.wsl.find("claude", r"\\wsl$\Test\home\me\other").await.unwrap();
    assert!(agent.is_none());
    assert!(distro.wsl.find("claude", "/home/me").await.unwrap().is_none());
}

#[tokio::test]
async fn a_missing_cli_is_downloaded_checked_and_installed_once() {
    let Some(node) = node() else { return eprintln!("skipped: node not found") };
    let made = tempfile::tempdir().unwrap();
    script(&made.path().join("package/claude"), "#!/bin/sh\n");
    let tarball = made.path().join("claude.tgz");
    let pack = std::process::Command::new("tar")
        .arg("-czf")
        .arg(&tarball)
        .arg("-C")
        .arg(made.path())
        .arg("package")
        .status();
    assert!(pack.unwrap().success());
    let tarball = std::fs::read(tarball).unwrap();
    let hash = BASE64_STANDARD.encode(Sha512::digest(&tarball));

    let (url, asked) = registry(tarball.clone(), "wrong".into()).await;
    let distro = Distro::with_env(node.clone(), &[("npm_config_registry", &url)]).await;
    let error = distro.wsl.find("claude", &distro.folder()).await.unwrap_err();
    assert!(error.ends_with("claude.tgz does not match its published sha512 hash"), "{error}");
    assert!(!distro.path("home/.coc").exists());
    drop(asked);

    let (url, mut asked) = registry(tarball, hash).await;
    let distro = Distro::with_env(node, &[("npm_config_registry", &url)]).await;
    let folder = distro.folder();
    let (one, two) =
        tokio::join!(distro.wsl.find("claude", &folder), distro.wsl.find("claude", &folder));
    assert!(one.unwrap().is_some() && two.unwrap().is_some());
    let program = "home/.coc/agents/anthropic-ai-claude-agent-sdk-linux-x64@1.0.0/claude";
    assert_eq!(
        std::fs::metadata(distro.path(program)).unwrap().permissions().mode() & 0o111,
        0o111
    );
    let mut urls = Vec::new();
    while let Ok(url) = asked.try_recv() {
        urls.push(url);
    }
    assert_eq!(urls, ["/@anthropic-ai%2fclaude-agent-sdk-linux-x64/1.0.0", "/claude.tgz"]);
}

/// An npm registry with one package, and the paths it is asked for.
async fn registry(tarball: Vec<u8>, hash: String) -> (String, mpsc::UnboundedReceiver<String>) {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    let about = json!({
        "dist": { "tarball": format!("{url}/claude.tgz"), "integrity": format!("sha512-{hash}") },
    });
    let (paths, asked) = mpsc::unbounded_channel();
    tokio::spawn(async move {
        while let Ok((stream, _)) = listener.accept().await {
            let mut stream = BufReader::new(stream);
            let mut request = String::new();
            while !request.ends_with("\r\n\r\n") {
                if stream.read_line(&mut request).await.unwrap() == 0 {
                    break;
                }
            }
            let path = request.split(' ').nth(1).unwrap_or_default().to_owned();
            let body =
                if path.ends_with(".tgz") { tarball.clone() } else { about.to_string().into() };
            let _ = paths.send(path);
            let head = format!(
                "HTTP/1.1 200 OK\r\ncontent-length: {}\r\nconnection: close\r\n\r\n",
                body.len()
            );
            stream.write_all(&[head.into_bytes(), body].concat()).await.unwrap();
        }
    });
    (url, asked)
}

#[tokio::test]
async fn the_bridge_answers_with_cocs_tools() {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let endpoint = format!("http://{}/abc", listener.local_addr().unwrap());
    tokio::spawn(async move {
        let (stream, _) = listener.accept().await.unwrap();
        let mut stream = BufReader::new(stream);
        let mut request = String::new();
        while !request.ends_with("\r\n\r\n") {
            stream.read_line(&mut request).await.unwrap();
        }
        assert!(request.starts_with("POST /abc/list "), "{request}");
        assert!(request.to_lowercase().contains("authorization: bearer secret"), "{request}");
        let body = json!({ "tools": [{ "name": "ask_user", "inputSchema": {} }] }).to_string();
        let answer = format!("HTTP/1.1 200 OK\r\ncontent-length: {}\r\n\r\n{body}", body.len());
        stream.write_all(answer.as_bytes()).await.unwrap();
    });
    let mut bridge = tokio::process::Command::new(env!("CARGO_BIN_EXE_coc-server"))
        .arg("tool-bridge")
        .env("COC_LLM_TOOLS_ENDPOINT", endpoint)
        .env("COC_LLM_TOOLS_TOKEN", "secret")
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .unwrap();
    let mut input = bridge.stdin.take().unwrap();
    input.write_all(b"{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"tools/list\"}\n").await.unwrap();
    let mut lines = BufReader::new(bridge.stdout.take().unwrap()).lines();
    let line = tokio::time::timeout(WAIT, lines.next_line()).await.unwrap().unwrap().unwrap();
    let answer: Value = serde_json::from_str(&line).unwrap();
    assert_eq!(answer["result"]["tools"][0]["name"], "ask_user");
    drop(input);
    assert!(tokio::time::timeout(WAIT, bridge.wait()).await.unwrap().unwrap().success());
}

#[tokio::test(flavor = "multi_thread")]
async fn a_sandbox_gets_its_folder_and_its_setup_there() {
    let distro = distro!();
    let wsl = SandboxWsl::new(Ok(distro.wsl.clone()));
    let config = |on: bool, location: &str| {
        let config = json!({ "wslEnabled": on, "wslDistro": "Test", "location": location });
        Js::from_value(&config)
    };
    let (off, home) = (config(false, ""), config(true, "D:\\sandboxes"));
    wsl.prepare(&off).await.unwrap();
    assert_eq!((wsl.location(&off), wsl.location(&home)), (None, None));

    std::fs::write(distro.path("broken"), "").unwrap();
    let error = wsl.prepare(&home).await.unwrap_err();
    assert_eq!(error, "WSL distribution \"Test\" could not start: it is broken");
    std::fs::remove_file(distro.path("broken")).unwrap();
    wsl.prepare(&home).await.unwrap();
    let folder = distro.path("home/.coc/sandboxes").to_str().unwrap().replace('/', "\\");
    assert!(wsl.location(&home).unwrap().ends_with(&format!(r"\Test{folder}")));
    let chosen = config(true, "/srv/sandboxes");
    assert_eq!(wsl.location(&chosen), None);
    wsl.prepare(&chosen).await.unwrap();
    assert!(wsl.location(&chosen).unwrap().ends_with(r"\Test\srv\sandboxes"));

    let (cwd, app) = (distro.folder(), distro.path("app"));
    let env = vec![("SAVED".to_owned(), "a b".to_owned())];
    let ran = tokio::task::spawn_blocking(move || {
        let runtime = tokio::runtime::Handle::current();
        let run =
            |script: &str, cwd: &str, limit| wsl.run_setup(script, cwd, &env, limit, &runtime);
        assert!(run("true", "/srv", WAIT).is_none());
        let good = run(r#"pwd; echo "$SAVED|$SERVER_ONLY""#, &cwd, WAIT).unwrap();
        let bad = run("echo no such tool >&2; exit 3", &cwd, WAIT).unwrap();
        let script = "echo begun; setsid sh -c 'echo $$ > left; exec sleep 300' & sleep 300";
        (good, bad, run(script, &cwd, Duration::from_secs(3)).unwrap())
    });
    let (good, bad, long) = ran.await.unwrap();
    let app = app.canonicalize().unwrap();
    assert_eq!(good, Ok((true, format!("{}\na b|\n", app.display()))));
    assert_eq!(bad, Ok((false, "no such tool\n".to_owned())));
    assert_eq!(long, Ok((false, "begun\n\nStopped after 0.05 minutes".to_owned())));
    distro.until("what the setup started has ended", || !distro.runs("app/left")).await;
}
