//! Whole turns on the core's fake `codex app-server` (skipped when `node` is
//! missing).

use std::process::Command;
use std::sync::Mutex;

use coc_native_core::sqlite::Database;
use coc_native_core::store::process_ops::insert_process_json;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::sync::oneshot;
use tokio_util::sync::CancellationToken;

use super::*;
use crate::chat_turns::{Ask, McpTokens, Prompt};
use crate::turn_guard::tests::Answers as Approves;
use crate::turn_guard::{Approvals, Decision};
use crate::turns::Turn as Task;

const WAIT: Duration = Duration::from_secs(20);
const WRAPPED: &str = "/bin/bash -lc 'dd if=/dev/zero of=/dev/null count=1'";

fn node() -> Option<String> {
    let node = std::env::var("NODE").unwrap_or_else(|_| "node".into());
    Command::new(&node).arg("--version").output().ok().filter(|o| o.status.success()).map(|_| node)
}

macro_rules! host {
    () => {
        match node() {
            Some(node) => Host::new(node),
            None => return eprintln!("skipped: node not found"),
        }
    };
}

struct NoTokens;

#[async_trait]
impl McpTokens for NoTokens {
    async fn answer(&self, _request: &Value) -> Result<Value, String> {
        Err("none".into())
    }
}

struct Host {
    chats: ChatDatabase,
    provider: CodexProvider,
    data: tempfile::TempDir,
}

/// A turn in progress.
struct Running {
    reply: tokio::task::JoinHandle<Reply>,
    events: mpsc::UnboundedReceiver<Event>,
    steers: mpsc::UnboundedSender<Steer>,
    cancel: CancellationToken,
    approver: Arc<Approves>,
}

impl Host {
    fn new(node: String) -> Self {
        let data = tempfile::tempdir().unwrap();
        let script = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../core/tests/fixtures/codex_client/fake-app-server.mjs");
        let mut env: HashMap<String, String> = ["PATH", "SystemRoot"]
            .into_iter()
            .filter_map(|name| Some((name.to_owned(), std::env::var(name).ok()?)))
            .collect();
        let log = data.path().join("codex.log");
        env.insert("FAKE_CODEX_LOG".into(), log.to_string_lossy().into_owned());
        env.insert("FAKE_LOG_PARAMS".into(), "1".into());
        env.insert("COC_TURN_OWNER_CODEX".into(), "server".into());
        let sessions = data.path().join("sessions");
        env.insert("COC_CODEX_SESSIONS_DIR".into(), sessions.to_string_lossy().into_owned());
        let launch = CodexLaunch {
            start_dir: data.path().to_owned(),
            program: Some((node, vec![script.to_string_lossy().into_owned()])),
            home: data.path().to_owned(),
            env,
        };
        let chats = ChatDatabase::default();
        chats.open(&data.path().to_string_lossy()).unwrap();
        let chat = json!({
            "id": "chat", "type": "chat", "promptPreview": "Hi", "fullPrompt": "Hi",
            "status": "running", "startTime": "2026-01-01T00:00:00.000Z",
            "metadata": { "workspaceId": "w" },
        });
        let turns = json!([{
            "role": "user", "content": "Hi", "timestamp": "2026-01-01T00:00:01.000Z",
            "turnIndex": 0, "timeline": [],
        }]);
        let database: Database = chats.get().unwrap();
        insert_process_json(&database, &chat.to_string(), &turns.to_string()).unwrap();
        let provider = CodexProvider::new(launch, chats.clone(), WslAgents::for_process().unwrap());
        Self { chats, provider, data }
    }

    fn turn(&self, prompt: &str) -> Prepared {
        let task = Task {
            queue: 1,
            task_id: "task".into(),
            attempt: 1,
            process_id: "chat".into(),
            repo_id: "w".into(),
            root_path: "/repo".into(),
            task_type: "chat".into(),
            kind: "chat".into(),
            provider: "codex".into(),
            timeout_ms: None,
            payload: json!({ "prompt": prompt }).to_string(),
            config: "{}".into(),
        };
        Prepared {
            ask: Ask::new(task, json!({})).unwrap(),
            settings: Settings {
                provider: "codex".into(),
                mode: "interactive".into(),
                working_directory: self.data.path().to_string_lossy().into_owned(),
                infinite_sessions: json!({ "enabled": true }),
                timeout_ms: 60_000.0,
                idle_timeout_ms: 60_000.0,
                keep_warm: true,
                approve_permissions: true,
                guard_commands: true,
                attended: true,
                ..Settings::default()
            },
            prompt: Prompt { prompt: prompt.into(), ..Prompt::default() },
            tools: None,
        }
    }

    fn start(&self, turn: Prepared, decision: Decision) -> Running {
        self.chats.live_turns().begin("chat");
        let (events, sent) = mpsc::unbounded_channel();
        let (steers, steered) = mpsc::unbounded_channel();
        let cancel = CancellationToken::new();
        let approver = Arc::new(Approves(Ok(decision), Mutex::default()));
        let guard = Guard {
            enabled: turn.settings.guard_commands,
            chat: "chat".into(),
            approvals: Approvals::default(),
            approver: turn.settings.attended.then(|| approver.clone() as _),
            events: events.clone(),
            stop: cancel.clone(),
        };
        let links = Links {
            events,
            steers: steered,
            cancel: cancel.clone(),
            guard,
            mcp_tokens: Arc::new(NoTokens),
        };
        let provider = self.provider.clone();
        let reply = tokio::spawn(async move { provider.run(&turn, links).await });
        Running { reply, events: sent, steers, cancel, approver }
    }

    async fn run(&self, turn: Prepared) -> (Reply, Vec<Event>) {
        self.start(turn, Decision::Deny).end().await
    }

    /// The lines of the fake's log that start with `what`.
    fn logged(&self, what: &str) -> Vec<String> {
        let log = std::fs::read_to_string(self.data.path().join("codex.log")).unwrap_or_default();
        log.lines().filter(|line| line.starts_with(what)).map(str::to_owned).collect()
    }

    /// The params of each `method` request.
    fn sent(&self, method: &str) -> Vec<Value> {
        let prefix = format!("{method} ");
        let params = |line: &String| {
            let json = line.split_once(' ')?.1;
            let json = json.strip_prefix("config ").unwrap_or(json);
            serde_json::from_str(json).ok()
        };
        self.logged(&prefix).iter().filter_map(params).collect()
    }

    fn content(&self) -> Js {
        self.chats.live_turns().get("chat").unwrap().live().prop("content")
    }
}

impl Running {
    async fn end(mut self) -> (Reply, Vec<Event>) {
        drop(self.steers);
        let reply = tokio::time::timeout(WAIT, self.reply).await.expect("an end").unwrap();
        let mut events = Vec::new();
        while let Ok(event) = self.events.try_recv() {
            events.push(event);
        }
        (reply, events)
    }

    /// Wait until the thread exists.
    async fn session(&mut self) -> String {
        loop {
            if let Event::Session(id) = self.events.recv().await.expect("a session") {
                return id;
            }
        }
    }
}

#[tokio::test]
async fn a_turn_answers_and_its_reply_is_written_as_it_streams() {
    let host = host!();
    let mut turn = host.turn("hello");
    turn.settings.model = Some("gpt-5.4".into());
    turn.settings.reasoning_effort = Some("high".into());
    turn.prompt.system_message = Some(json!({ "mode": "append", "content": "Be brief." }));
    turn.settings.codex_thread_config = Some(json!({ "model_auto_compact_token_limit": 9 }));
    turn.tools = Some(CocTools {
        url: "http://127.0.0.1:1/mcp".into(),
        token: "secret".into(),
        names: vec!["react".into(), "ask_user".into()],
        overrides: vec!["ask_user".into()],
    });
    let (reply, events) = host.run(turn).await;
    assert_eq!(reply.error, None);
    assert_eq!(reply.text, "echo: [System instructions]:\nBe brief.\n\nhello");
    assert_eq!(reply.session_id.as_deref(), Some("thread-1"));
    assert_eq!(reply.model.as_deref(), Some("gpt-5.4"));
    assert_eq!(reply.usage.as_ref().unwrap()["inputTokens"], 10, "{:?}", reply.usage);
    assert_eq!(events[0], Event::Session("thread-1".into()));
    assert!(events.iter().any(|e| matches!(e, Event::Tools(t) if t["provider"] == "codex")));
    assert_eq!(host.content(), Js::str(reply.text.clone()));

    let started = &host.sent("thread/start")[0];
    assert_eq!(started["model"], "gpt-5.4");
    assert_eq!(started["approvalPolicy"], "untrusted");
    assert_eq!(started["sandbox"], "danger-full-access");
    let config = &started["config"];
    assert_eq!(config["model_auto_compact_token_limit"], 9, "{started}");
    let server = &config["mcp_servers"]["coc_llm_tools"];
    assert_eq!(server["http_headers"]["Authorization"], "Bearer secret");
    assert_eq!(server["enabled_tools"], json!(["ask_user", "react"]));
    assert_eq!(server["tool_timeout_sec"], 31_536_000);
    assert_eq!(host.sent("turn/start")[0]["effort"], "high");
}

#[tokio::test]
async fn tool_calls_go_into_the_reply_and_usage_and_compactions_come_from_the_rollout() {
    let host = host!();
    let day = host.data.path().join("sessions/2026/01/01");
    std::fs::create_dir_all(&day).unwrap();
    let token_count = |total: u64| {
        json!({ "type": "event_msg", "payload": { "type": "token_count", "info": {
            "last_token_usage": { "total_tokens": total }, "model_context_window": 272_000,
        } } })
        .to_string()
    };
    let rollout =
        [token_count(9000), json!({ "type": "compacted" }).to_string(), token_count(1200)];
    std::fs::write(day.join("rollout-2026-thread-1.jsonl"), rollout.join("\n") + "\n").unwrap();

    let (reply, events) = host.run(host.turn("write files")).await;
    assert_eq!(reply.error, None);
    let usage = reply.usage.unwrap();
    assert_eq!((&usage["currentTokens"], &usage["tokenLimit"]), (&json!(1200), &json!(272_000)));
    let compaction = events.iter().find_map(|event| match event {
        Event::Compaction(event) => Some(event),
        _ => None,
    });
    let compaction = compaction.expect("a compaction");
    assert_eq!(
        (&compaction["tokensBefore"], &compaction["tokensAfter"]),
        (&json!(9000), &json!(1200))
    );

    let live = host.chats.live_turns().get("chat").unwrap().live();
    let timeline = live.prop("timeline").stringify().unwrap();
    assert!(timeline.contains("a.txt"), "{timeline}");
}

#[tokio::test]
async fn a_failed_turn_says_why_and_its_process_is_not_kept() {
    let host = host!();
    let (reply, _) = host.run(host.turn("please fail")).await;
    let error = reply.error.unwrap();
    assert!(error.contains("model refused"), "{error}");
    assert_eq!(reply.session_id.as_deref(), Some("thread-1"));
    assert!(!host.provider.clients().is_warm("chat"));

    let mut mixed = host.turn("hello");
    mixed.settings.read_only_directories = vec!["/docs".into()];
    let error = host.run(mixed).await.0.error.unwrap();
    assert!(error.starts_with("Codex cannot enforce mixed read-only"), "{error}");
}

#[tokio::test]
async fn a_stopped_turn_ends_aborted() {
    let host = host!();
    let mut running = host.start(host.turn("please wait"), Decision::Deny);
    running.session().await;
    running.cancel.cancel();
    let (reply, _) = running.end().await;
    assert_eq!(reply.error.as_deref(), Some("Request aborted"));
    assert_eq!(host.logged("turn/interrupt").len(), 1);
    assert!(!host.provider.clients().is_warm("chat"));
}

#[tokio::test]
async fn a_message_steers_the_running_turn() {
    let host = host!();
    let mut running = host.start(host.turn("please wait"), Decision::Deny);
    running.session().await;
    // Not taken until the turn runs; the queue would keep it.
    loop {
        let (taken, answer) = oneshot::channel();
        let steer = Steer { text: "left".into(), attachments: Vec::new(), taken };
        running.steers.send(steer).ok().unwrap();
        if tokio::time::timeout(WAIT, answer).await.unwrap().unwrap() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    let (reply, _) = running.end().await;
    assert_eq!(reply.text, "steered: left");
}

#[tokio::test]
async fn every_layer_of_a_command_is_screened_before_it_runs() {
    let host = host!();
    let running = host.start(host.turn("approve this"), Decision::Deny);
    let approver = running.approver.clone();
    let (reply, events) = running.end().await;
    assert_eq!(reply.text, "decision:decline");
    let asked = approver.1.lock().unwrap().clone();
    assert_eq!(asked.len(), 1);
    assert_eq!(asked[0]["command"], WRAPPED);
    assert_eq!(asked[0]["matchedSegment"], "dd if=/dev/zero of=/dev/null count=1");
    assert!(events.iter().any(|e| matches!(e, Event::Guarded(r) if r["decision"] == "denied")));

    let (reply, _) = host.start(host.turn("approve this"), Decision::ApproveOnce).end().await;
    assert_eq!(reply.text, "decision:accept");

    // Without the guard Codex is not asked to ask; if it does, nobody answers yes.
    let mut off = host.turn("approve this");
    off.settings.guard_commands = false;
    let running = host.start(off, Decision::ApproveOnce);
    let approver = running.approver.clone();
    let (reply, _) = running.end().await;
    assert_eq!(reply.text, "decision:CoC does not handle this request");
    assert!(approver.1.lock().unwrap().is_empty());
    let policies: Vec<Value> = host
        .sent("thread/resume")
        .iter()
        .chain(&host.sent("thread/start"))
        .map(|p| p["approvalPolicy"].clone())
        .collect();
    assert!(policies.contains(&json!("never")), "{policies:?}");
}

#[tokio::test]
async fn a_chats_process_is_kept_for_its_next_turn_until_it_leaves() {
    let host = host!();
    let mut turn = host.turn("one");
    let (reply, _) = host.run(turn.clone()).await;
    assert_eq!(reply.text, "echo: one");
    assert!(host.provider.clients().is_warm("chat"));
    turn.settings.session_id = reply.session_id;
    turn.prompt.prompt = "two".into();
    let (reply, _) = host.run(turn.clone()).await;
    assert_eq!((reply.text.as_str(), reply.session_id.as_deref()), ("echo: two", Some("thread-1")));
    assert_eq!(host.logged("spawn").len(), 1, "one process for both turns");
    let ids: Vec<String> = (0..49).map(|id| format!("other-{id}")).chain(["chat".into()]).collect();
    let refs: Vec<&str> = ids.iter().map(String::as_str).collect();
    host.provider.leave_many(&refs).await;
    assert!(!host.provider.clients().is_warm("chat"));

    // Its own environment: a process of its own, gone with the turn.
    let mut own = host.turn("three");
    own.settings.environment_variables = json!({ "EXTRA": "1" }).as_object().cloned();
    assert_eq!(host.run(own).await.0.text, "echo: three");
    assert!(!host.provider.clients().is_warm("chat"));
    assert_eq!(host.logged("spawn").len(), 2);
}

#[tokio::test]
async fn a_compaction_takes_the_thread_from_the_chats_process() {
    let host = host!();
    let session_id = host.run(host.turn("one")).await.0.session_id.unwrap();
    let compaction = |session: &str, proxy: &str| Compaction {
        chat: "chat".into(),
        session_id: session.into(),
        working_directory: String::new(),
        instructions: Some("not for Codex".into()),
        codex_base_url: proxy.into(),
    };
    let done = host.provider.compact(&compaction(&session_id, "")).await.unwrap();
    // No rollout here: what the process said, 3000 before and 1200 after.
    assert_eq!(done.prop("tokensRemoved"), Js::Num(1800.0));
    assert_eq!(done.prop("contextUsage").prop("currentTokens"), Js::Num(1200.0));
    assert!(!host.provider.clients().is_warm("chat"));
    assert_eq!(host.logged("spawn").len(), 2);

    let failed = |done| match done {
        Err(CompactError::Failed(message)) => message,
        other => panic!("{other:?}"),
    };
    let message = failed(host.provider.compact(&compaction("missing", "")).await);
    assert!(message.starts_with("Codex thread/resume failed for thread missing"), "{message}");
    failed(host.provider.compact(&compaction(&session_id, "http://127.0.0.1:1")).await);
    assert_eq!(host.logged("spawn").len(), 3, "not without its proxy");

    let day = host.data.path().join("sessions/2026/01/01");
    std::fs::create_dir_all(&day).unwrap();
    let count = json!({ "type": "event_msg", "payload": { "type": "token_count", "info": {
        "last_token_usage": { "total_tokens": 9000 }, "model_context_window": 272_000,
    } } });
    std::fs::write(day.join("rollout-2026-thread-1.jsonl"), format!("{count}\n")).unwrap();
    let done = host.provider.compact(&compaction(&session_id, "")).await.unwrap();
    // The rollout names no compaction, so the process's word stands.
    assert_eq!(done.prop("tokensRemoved"), Js::Num(1800.0));
}

#[tokio::test]
async fn a_question_outside_a_chat_is_answered_or_ends_in_time() {
    let host = host!();
    let question = |prompt: &str, limit| Question {
        prompt: prompt.into(),
        model: Some("gpt-5".into()),
        limit,
        ..Question::default()
    };
    let ask = async |question| {
        host.provider.answer(question, "").await.map(|reply| (reply.text, reply.usage.to_json()))
    };
    let long = Duration::from_secs(30);
    let (text, usage) = ask(question("Is it met?", long)).await.unwrap();
    assert_eq!(text, "echo: Is it met?");
    assert!(usage.contains("\"totalTokens\""), "{usage}");
    let told = Question { instructions: Some("Be brief.".into()), ..question("Now?", long) };
    let (text, _) = ask(told).await.unwrap();
    assert_eq!(text, "echo: [System instructions]:\nBe brief.\n\nNow?");
    assert!(ask(question("please fail", long)).await.unwrap_err().contains("model refused"));
    let late = ask(question("please wait", Duration::from_millis(300))).await;
    assert_eq!(late, Err("Request timed out after 300ms".into()));

    let around = host.provider.answer(question("Is it met?", long), "http://127.0.0.1:9").await;
    assert!(around.err().unwrap().starts_with("Nothing answered at http://127.0.0.1:9."));
}

/// A proxy that answers `/health`, and its address.
async fn proxy() -> (tokio::task::JoinHandle<()>, String) {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = format!("http://{}", listener.local_addr().unwrap());
    let serving = tokio::spawn(async move {
        loop {
            let (mut stream, _) = listener.accept().await.unwrap();
            let _ = stream.read(&mut [0; 1024]).await;
            let answer = b"HTTP/1.1 200 OK\r\ncontent-length: 0\r\nconnection: close\r\n\r\n";
            let _ = stream.write_all(answer).await;
        }
    });
    (serving, address)
}

#[tokio::test]
async fn a_changed_proxy_gives_the_chat_a_new_process_and_a_dead_one_fails_the_turn() {
    let host = host!();
    let mut turn = host.turn("one");
    assert_eq!(host.run(turn.clone()).await.0.error, None);

    let (serving, address) = proxy().await;
    turn.settings.codex_base_url = address.clone();
    for _ in 0..2 {
        assert_eq!(host.run(turn.clone()).await.0.text, "echo: one");
    }
    assert_eq!(host.logged("spawn").len(), 2, "one before the change, one after");

    serving.abort();
    let _ = serving.await;
    let error = host.run(turn.clone()).await.0.error;
    let expected = format!("Nothing answered at {address}. Check that the proxy is running.");
    assert_eq!(error, Some(expected));
    assert_eq!(host.logged("turn/start").len(), 3, "nothing went around it");

    turn.settings.codex_base_url = String::new();
    assert_eq!(host.run(turn).await.0.error, None);
    assert_eq!(host.logged("spawn").len(), 3);
}

#[test]
fn processes_never_get_the_owner_switches_and_get_the_chats_variables() {
    let launch = CodexLaunch {
        start_dir: PathBuf::from("/nowhere"),
        program: Some(("codex".into(), Vec::new())),
        home: PathBuf::from("/home"),
        env: [("PATH", "/bin"), ("COC_TURN_OWNER_CODEX", "server"), ("COC_SERVE_RUST_FRONT", "1")]
            .into_iter()
            .map(|(key, value)| (key.to_owned(), value.to_owned()))
            .collect(),
    };
    let extra = json!({ "PATH": "/x", "N": 1 });
    let spawn = launch.spawn("", extra.as_object(), None).unwrap();
    let env = spawn.env.unwrap();
    assert_eq!(env, [("N".to_owned(), "1".to_owned()), ("PATH".to_owned(), "/x".to_owned())]);
    assert!(spawn.prefix_args.is_empty());
    let proxied = launch.spawn("http://127.0.0.1:8080/", None, None).unwrap();
    let base_url = "openai_base_url=\"http://127.0.0.1:8080/codex\"";
    assert_eq!(proxied.prefix_args, ["-c", base_url]);
    assert_eq!(launch.sessions_root(), PathBuf::from("/home/.codex/sessions"));
    let missing = CodexLaunch { program: None, ..launch };
    assert!(missing.spawn("", None, None).unwrap_err().starts_with("Codex CLI not found"));
}

#[test]
fn a_native_codex_is_found_above_the_entry() {
    let dir = tempfile::tempdir().unwrap();
    let Ok(missing) = find_codex(dir.path()) else {
        let (triple, package) = match (std::env::consts::OS, std::env::consts::ARCH) {
            ("linux", "x86_64") => ("x86_64-unknown-linux-musl", "codex-linux-x64"),
            _ => return,
        };
        let bin = dir
            .path()
            .join("node_modules/@openai")
            .join(package)
            .join("vendor")
            .join(triple)
            .join("bin");
        std::fs::create_dir_all(&bin).unwrap();
        std::fs::write(bin.join("codex"), "").unwrap();
        let entry = dir.path().join("dist/deep");
        std::fs::create_dir_all(&entry).unwrap();
        assert_eq!(find_codex(&entry).unwrap(), bin.join("codex"));
        return;
    };
    panic!("found {missing:?} in an empty folder");
}

/// An installed `coc` is a link in a `bin` folder: the search starts where the
/// link leads, as Node's does.
#[cfg(unix)]
#[test]
fn the_search_starts_in_the_real_folder_of_a_linked_entry() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().canonicalize().unwrap();
    let (dist, bin) = (root.join("lib/coc/dist"), root.join("bin"));
    std::fs::create_dir_all(&dist).unwrap();
    std::fs::create_dir_all(&bin).unwrap();
    std::fs::write(dist.join("index.js"), "").unwrap();
    std::os::unix::fs::symlink("../lib/coc/dist/index.js", bin.join("coc")).unwrap();
    assert_eq!(CodexLaunch::for_process(&bin.join("coc")).unwrap().start_dir, dist);
    // An entry inside an `app.asar` is no file on disk.
    let packed = root.join("app.asar/dist/index.js");
    assert_eq!(CodexLaunch::for_process(&packed).unwrap().start_dir, root.join("app.asar/dist"));
}

#[test]
fn input_is_text_or_text_and_images() {
    assert_eq!(input("hi", None, &[], None), "\"hi\"");
    let image = json!({ "type": "file", "path": "/tmp/a.png" });
    let other = json!({ "type": "file", "path": "/tmp/a.txt" });
    let parts: Value =
        serde_json::from_str(&input("hi", Some("S"), &[image, other], None)).unwrap();
    assert_eq!(
        parts,
        json!([
            { "type": "text", "text": "[System instructions]:\nS\n\nhi" },
            { "type": "local_image", "path": "/tmp/a.png" },
        ])
    );
}

/// An exec event of an item, as the Codex client gives it.
fn item(kind: &str, item: Value) -> String {
    json!({ "type": kind, "item": item }).to_string()
}

fn wait(started: bool, named: &[&str]) -> String {
    let kind = if started { "item.started" } else { "item.completed" };
    let item = json!({ "type": "collabAgentToolCall", "id": "w", "tool": "wait",
        "receiverThreadIds": named });
    self::item(kind, item)
}

fn activity(kind: &str, agent: &str) -> String {
    let item =
        json!({ "type": "subAgentActivity", "id": "s", "kind": kind, "agentThreadId": agent });
    self::item("item.completed", item)
}

#[test]
fn an_agent_only_waits_in_a_wait_for_nothing_of_its_own() {
    let mut waiting = Waiting::default();
    assert!(!waiting.only_waits());
    assert!(!waiting.see(&item("item.started", json!({ "type": "agentMessage", "id": "m" }))));
    assert!(waiting.see(&wait(true, &[])));
    assert!(waiting.only_waits());
    waiting.told = true;
    assert!(!waiting.only_waits(), "once per wait");
    assert!(waiting.see(&wait(false, &[])));
    assert!(!waiting.only_waits());
    assert!(waiting.see(&wait(true, &[])));
    assert!(waiting.only_waits(), "the next wait may be told again");
}

#[test]
fn a_wait_beside_its_own_running_sub_agents_is_left_alone() {
    let mut waiting = Waiting::default();
    assert!(waiting.see(&activity("started", "a")));
    let spawned = json!({ "type": "collabAgentToolCall", "id": "p", "tool": "spawnAgent",
        "receiverThreadIds": ["b"] });
    // Spawned is known once the call is over.
    assert!(!waiting.see(&item("item.started", spawned.clone())));
    assert!(waiting.see(&item("item.completed", spawned)));
    assert!(waiting.see(&wait(true, &[])));
    assert!(!waiting.only_waits());
    assert!(waiting.see(&activity("completed", "a")));
    assert!(!waiting.only_waits(), "b runs");
    assert!(waiting.see(&activity("interrupted", "b")));
    assert!(waiting.only_waits());
    assert!(waiting.see(&activity("interacted", "a")));
    assert!(!waiting.only_waits(), "a was given more to do");
}

#[test]
fn a_wait_that_names_its_agents_waits_for_its_own() {
    let mut waiting = Waiting::default();
    assert!(waiting.see(&wait(true, &["a"])));
    assert!(!waiting.only_waits());
}
