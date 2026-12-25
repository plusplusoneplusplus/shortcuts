use std::path::Path;

use coc_api::v1::{SendMessageRequest, SendMessageResponse};
use coc_native_core::mcp_oauth::RegisterMcpOAuthInput;
use coc_native_core::store::process_ops::register_workspace_json;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;

use super::*;
use crate::copilot_clis::tests::node;
use crate::services::ConnectError;
use crate::turn_writes::Line;

const TEAMS_URL: &str = "https://teams.example/tenants/11111111-1111-4111-8111-111111111111/mcp";

/// The repo `r` with `servers` in its file, and a home folder of its own.
struct Setup {
    dir: tempfile::TempDir,
    own: OwnMcpServers,
}

impl Setup {
    fn new(config: Value, servers: Value, enabled: Value) -> Self {
        let dir = tempfile::tempdir().unwrap();
        let (home, repo) = (dir.path().join("home"), dir.path().join("repo"));
        std::fs::create_dir_all(repo.join(".vscode")).unwrap();
        std::fs::create_dir_all(&home).unwrap();
        let file = json!({ "servers": servers }).to_string();
        std::fs::write(repo.join(".vscode").join("mcp.json"), file).unwrap();
        let data_dir = dir.path().to_str().unwrap();
        let chats = ChatDatabase::default();
        chats.open(data_dir).unwrap();
        let repo =
            json!({ "id": "r", "name": "r", "rootPath": repo, "enabledMcpServers": enabled });
        register_workspace_json(&chats.get().unwrap(), &repo.to_string()).unwrap();
        let settings = LiveConfig::default();
        let config = Js::from_value(&config);
        settings.open(&format!("{data_dir}/config.yaml"), Some(config)).unwrap();
        let stores = Stores { chats: Some(chats), settings: Some(settings), ..Stores::default() };
        let providers = Arc::new(OwnProviders::new(&stores, data_dir.to_owned(), dir.path()));
        let mut own = OwnMcpServers::new(&stores, providers, Arc::default(), data_dir).unwrap();
        // Nothing of this computer's user is read.
        own.tokens = Arc::new(Tokens { secret: |_, _| None, ..Tokens::new(&home, |_| None) });
        own.home = home;
        Self { dir, own }
    }

    fn write(&self, file: &str, content: Value) {
        let file = self.own.home.join(file);
        std::fs::create_dir_all(file.parent().unwrap()).unwrap();
        std::fs::write(file, content.to_string()).unwrap();
    }

    async fn ask(&self, discover: bool) -> Value {
        let body = json!({ "repoId": "r", "discoverTools": discover });
        self.own.answer("mcp-server-state", &body).await.unwrap().unwrap()
    }
}

/// An MCP server over HTTP that wants `token`, if there is one.
async fn serve(token: Option<&'static str>) -> String {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}/mcp", listener.local_addr().unwrap());
    tokio::spawn(async move {
        while let Ok((mut stream, _)) = listener.accept().await {
            tokio::spawn(async move {
                let (mut got, mut part) = (String::new(), [0; 4096]);
                let body = loop {
                    let read = stream.read(&mut part).await.unwrap_or(0);
                    if read == 0 {
                        return;
                    }
                    got.push_str(&String::from_utf8_lossy(&part[..read]));
                    let Some((head, body)) = got.split_once("\r\n\r\n") else { continue };
                    let head = head.to_lowercase();
                    let length = head.split("content-length: ").nth(1);
                    let length = length.and_then(|rest| rest.lines().next()?.parse().ok());
                    if body.len() >= length.unwrap_or(0) {
                        break body.to_owned();
                    }
                };
                let asked: Value = serde_json::from_str(&body).unwrap_or_default();
                let result = match asked["method"].as_str() {
                    Some("initialize") => json!({
                        "protocolVersion": "2025-06-18", "capabilities": {},
                        "serverInfo": { "name": "Made up", "version": "1" },
                    }),
                    Some("tools/list") => json!({ "tools": [
                        { "name": "find", "description": "Find it",
                          "inputSchema": { "type": "object" } },
                        { "name": "plain" },
                    ] }),
                    _ => Value::Null,
                };
                let allowed = token.is_none_or(|token| got.contains(&format!("Bearer {token}")));
                let (status, body) = match (allowed, result.is_null()) {
                    (false, _) => ("401 Unauthorized", String::new()),
                    (_, true) => ("202 Accepted", String::new()),
                    _ => {
                        let id = &asked["id"];
                        let answer = json!({ "jsonrpc": "2.0", "id": id, "result": result });
                        ("200 OK", answer.to_string())
                    }
                };
                let answer = format!(
                    "HTTP/1.1 {status}\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}",
                    body.len()
                );
                let _ = stream.write_all(answer.as_bytes()).await;
            });
        }
    });
    url
}

fn remote(url: &str) -> Value {
    json!({ "type": "http", "url": url })
}

#[tokio::test]
async fn a_servers_state_follows_who_keeps_its_sign_in() {
    let servers = json!({
        "signed": remote("https://signed.example/mcp"),
        "old": remote("https://old.example/mcp"),
        "new": remote("https://new.example/mcp"),
        "local": { "command": "true" },
        "off": { "command": "true", "enabled": false },
        "unlisted": { "command": "true" },
        TEAMS: remote(TEAMS_URL),
    });
    let on = json!(["signed", "old", "new", "local", "off", TEAMS]);
    let expires = (now_ms() / 1000.0).floor() + 3600.0;
    let known = |name: &str, url: &str, server: &str, token: &str, until: &str, at: f64| json!({ name: server, url: format!("https://{server}.example/mcp"), token: "t", until: at });
    for provider in ["codex", "claude", "freehand"] {
        let config = json!({ "defaultProvider": provider, "mcpOauth": { "enabled": true } });
        let setup = Setup::new(config, servers.clone(), on.clone());
        let entry = |server: &str, at: f64| {
            known("server_name", "server_url", server, "access_token", "expires_at", at * 1000.0)
        };
        let tokens = json!({ "a": entry("signed", expires), "b": entry("old", 1.0) });
        setup.write(".codex/.credentials.json", tokens);
        let entry = |server: &str, at: f64| {
            known("serverName", "serverUrl", server, "accessToken", "expiresAt", at * 1000.0)
        };
        let tokens = json!({ "a": entry("signed", expires), "b": entry("old", 1.0) });
        setup.write(".claude/.credentials.json", json!({ "mcpOAuth": tokens }));

        let mut answer = setup.ask(false).await;
        assert_eq!(answer["tools"], json!({}));
        let states = answer["servers"].take();
        let state =
            |name: &str| (states[name]["status"].clone(), states[name]["authStatus"].clone());
        let is = |status: &str, auth: &str| (json!(status), json!(auth));
        if provider == "freehand" {
            assert_eq!(state("signed"), is("unknown", "unknown"));
        } else {
            assert_eq!(state("signed"), is("ok", "authenticated"), "{provider}");
            assert_eq!(states["signed"]["authExpiresAt"], json!(expires));
            assert_eq!(state("old"), is("auth", "expired"), "{provider}");
        }
        assert_eq!(state("new"), is("unknown", "unknown"));
        assert_eq!(states["new"].get("authExpiresAt"), None);
        assert_eq!(state("local"), is("ok", "not-required"));
        assert_eq!(state("off").0, "off");
        assert_eq!(state("unlisted").0, "off");
        assert_eq!(state(TEAMS), is("auth", "required"));
    }
}

#[tokio::test]
async fn connecting_lists_the_tools_and_is_remembered() {
    let (open, closed) = (serve(None).await, serve(Some("right")).await);
    let mut key = remote(&closed);
    key["headers"] = json!({ "Authorization": "Bearer right" });
    let mut servers = json!({
        "open": remote(&open), "closed": remote(&closed), "key": key,
        "gone": remote("http://127.0.0.1:1/mcp"),
        "nameless": { "type": "http" }, "off": remote(&open),
        TEAMS: remote(TEAMS_URL),
    });
    let script = "require('readline').createInterface({ input: process.stdin }).on('line', line => { const { id, method } = JSON.parse(line); const result = method === 'initialize' ? { protocolVersion: '2025-06-18', capabilities: {}, serverInfo: { name: process.env.SHOWN, version: '1' } } : { tools: [{ name: require('path').basename(process.cwd()) }] }; if (id !== undefined) { console.log(JSON.stringify({ jsonrpc: '2.0', id, result })); } });";
    let node = node();
    if let Some(node) = &node {
        servers["local"] = json!({
            "command": node, "args": ["-e", script], "env": { "SHOWN": "Local" }, "cwd": ".vscode",
        });
    }
    let on = json!(["open", "closed", "key", "gone", "nameless", "local", TEAMS]);
    let setup = Setup::new(json!({ "defaultProvider": "codex" }), servers, on);
    let answer = setup.ask(true).await;
    let (states, tools) = (&answer["servers"], &answer["tools"]);
    let found = json!({ "status": "ok", "serverName": "Made up", "tools": [
        { "name": "find", "description": "Find it", "inputSchema": r#"{"type":"object"}"# },
        { "name": "plain" },
    ] });
    assert_eq!((&tools["open"], &tools["key"]), (&found, &found));
    assert_eq!(
        (&tools["closed"]["status"], &tools["closed"]["errorKind"]),
        (&json!("error"), &json!("auth"))
    );
    assert_eq!(tools["gone"]["status"], "error");
    assert_eq!(tools["gone"].get("errorKind"), None);
    assert_eq!((tools.get("nameless"), tools.get("off")), (None, None));
    // Without an account it is not even asked.
    let teams =
        json!({ "status": "error", "tools": [], "error": "LoginRequired", "errorKind": "auth" });
    assert_eq!(tools[TEAMS], teams);
    if node.is_some() {
        assert_eq!(
            (&tools["local"]["serverName"], &tools["local"]["tools"][0]["name"]),
            (&json!("Local"), &json!(".vscode"))
        );
    }
    let statuses = |states: &Value| {
        ["open", "closed", "key", "gone", "off"].map(|name| states[name]["status"].clone())
    };
    assert_eq!(statuses(states), ["ok", "auth", "ok", "err", "off"]);
    assert_eq!(states["closed"]["authStatus"], "required");
    assert_eq!(states["open"]["authStatus"], "unknown");
    // A later list has it still, until it is too old or the server is another.
    assert_eq!(statuses(&setup.ask(false).await["servers"]), statuses(states));
    let file = setup.dir.path().join("repo").join(".vscode").join("mcp.json");
    let other = json!({ "servers": { "open": remote(&closed) } }).to_string();
    std::fs::write(file, other).unwrap();
    assert_eq!(setup.ask(false).await["servers"]["open"]["status"], "unknown");
}

#[test]
fn the_teams_token_takes_the_place_of_a_configured_one() {
    let headers = vec![("authorization".into(), "Basic x".into()), ("X-A".into(), "1".into())];
    let endpoint = signed_in(Endpoint::Http { url: "u".into(), headers }, "t");
    let Endpoint::Http { headers, .. } = endpoint else { panic!("another kind") };
    let expected = [("X-A", "1"), ("Authorization", "Bearer t")];
    assert_eq!(headers, expected.map(|(name, value)| (name.to_owned(), value.to_owned())));
}

/// A server that Copilot's CLI is asked about.
fn defined(name: &str, root: &Path) -> Defined {
    let config = Js::from_value(&json!({
        "type": "http", "url": "https://x.example/mcp", "headers": { "X-Key": "secret" },
    }));
    Defined { name: name.into(), config, root: root.to_str().unwrap().into(), on: true }
}

#[tokio::test]
async fn copilots_cli_lists_the_tools_with_its_sign_in() {
    let Some(node) = node() else { return eprintln!("skipped: node not found") };
    let dir = tempfile::tempdir().unwrap();
    let script =
        Path::new(env!("CARGO_MANIFEST_DIR")).join("../core/tests/fixtures/copilot/fake-cli.cjs");
    let (log, signed_in) = (dir.path().join("log"), dir.path().join("signed-in"));
    let text = |path: &Path| path.to_str().unwrap().to_owned();
    let launch = Launch {
        command: node,
        args: vec![text(&script)],
        set: [
            ("COPILOT_HOME", dir.path()),
            ("FAKE_COPILOT_LOG", &log),
            ("FAKE_COPILOT_SIGNED_IN", &signed_in),
        ]
        .map(|(name, path)| (name.to_owned(), text(path)))
        .into(),
        ..Launch::default()
    };
    let ask = async |name: &str| {
        connect_with_copilot(
            Ok(Place::Here(launch.clone())),
            &defined(name, dir.path()),
            &["other".into()],
        )
        .await
    };
    for (name, kind) in [("mine", "auth"), ("off", "disabled"), ("broken", "connection")] {
        let (why, found) = ask(name).await.unwrap_err();
        assert_eq!(found, Some(kind), "{name}: {why}");
    }
    std::fs::write(&signed_in, "").unwrap();
    let found = json!({ "status": "ok", "tools": [
        { "name": "find", "description": "Find it", "inputSchema": r#"{"type":"object","a":1}"# },
        { "name": "plain" },
    ] });
    assert_eq!(ask("mine").await, Ok(found));
    let log = std::fs::read_to_string(&log).unwrap();
    assert!(log.contains(r#""disabledMcpServers":["other"]"#), "{log}");
    assert_eq!(log.matches("runtime.shutdown").count(), 4, "every CLI was ended: {log}");

    let gone = Launch { command: "/no/such/copilot".into(), ..Launch::default() };
    let failed =
        connect_with_copilot(Ok(Place::Here(gone)), &defined("mine", dir.path()), &[]).await;
    assert_eq!(failed, Err(unreachable_in_copilot()));
}

/// A sandbox in WSL, which a script plays: its own CLI is asked, with paths and
/// servers as they are there.
#[cfg(target_os = "linux")]
#[tokio::test]
async fn copilots_cli_in_wsl_lists_the_tools_of_a_sandbox_there() {
    use std::os::unix::fs::PermissionsExt;

    let Some(node) = node() else { return eprintln!("skipped: node not found") };
    let dir = tempfile::tempdir().unwrap();
    let path = |name: &str| dir.path().join(name).to_str().unwrap().to_owned();
    let program = |name: &str, text: String| {
        std::fs::create_dir_all(dir.path().join(name).parent().unwrap()).unwrap();
        std::fs::write(path(name), text).unwrap();
        std::fs::set_permissions(path(name), std::fs::Permissions::from_mode(0o755)).unwrap();
    };
    program("wsl.exe", include_str!("../../tests/common/wsl.sh").replace("<root>", &path("")));
    let cli =
        Path::new(env!("CARGO_MANIFEST_DIR")).join("../core/tests/fixtures/copilot/fake-cli.cjs");
    program(
        "home/.coc/agents/github-copilot-sdk-linux-x64@1.0.0/prebuilds/linux-x64/copilot-runtime",
        format!(
            "#!/bin/sh\nexport FAKE_COPILOT_LOG='{}' FAKE_LOG_PARAMS=1 FAKE_COPILOT_SIGNED_IN=/\n\
             pwd > '{}'\nexec '{node}' '{}' \"$@\"\n",
            path("log"),
            path("cwd"),
            cli.display()
        ),
    );
    for folder in ["app", "windows"] {
        std::fs::create_dir(path(folder)).unwrap();
    }
    let env = HashMap::from([
        ("PATH".to_owned(), std::env::var("PATH").unwrap()),
        ("GH_TOKEN".to_owned(), "made-up".to_owned()),
        ("SystemRoot".to_owned(), r"C:\Windows".to_owned()),
    ]);
    let agents = WslAgents::new(crate::wsl_agent::WslSettings {
        program: Some(path("wsl.exe")),
        bridge: "/none".into(),
        home: path("windows").into(),
        env: env.clone(),
    });
    // As Windows names the folder.
    let root = format!(r"\\wsl$\Test{}", path("app").replace('/', "\\"));
    let ask = async |url: &str| {
        let version = async { Ok(Some("1.0.0".to_owned())) };
        let wsl = agents.find_with("copilot", &root, version).await.unwrap().unwrap();
        let settings = CliSettings {
            start_dir: "/none".into(),
            program: None,
            home: path("windows").into(),
            env: env.clone(),
        };
        let mut server = defined("mine", Path::new(&root));
        server.config.set("url", Js::str(url));
        connect_with_copilot(Ok(Place::Wsl(settings, wsl)), &server, &[]).await
    };

    let found = ask("https://x.example/mcp").await.unwrap();
    assert_eq!(found["tools"][0]["name"], "find");
    assert_eq!(std::fs::read_to_string(path("cwd")).unwrap().trim(), path("app"));
    let log = std::fs::read_to_string(path("log")).unwrap();
    assert!(log.contains(&format!(r#""workingDirectory":"{}""#, path("app"))), "{log}");
    assert_eq!(log.matches("runtime.shutdown").count(), 1, "the CLI was ended: {log}");

    // Nothing listens there in WSL.
    let (why, _) = ask("http://127.0.0.1:1/mcp").await.unwrap_err();
    assert!(why.contains("without mirrored networking"), "{why}");
}

#[tokio::test]
async fn copilot_signs_in_when_it_is_the_default_and_the_settings_allow_it() {
    for (config, copilot) in [
        (json!({ "mcpOauth": { "enabled": true } }), true),
        (json!({ "mcpOauth": { "enabled": false } }), false),
        (json!({ "mcpOauth": { "enabled": true }, "defaultProvider": "claude" }), false),
    ] {
        let setup = Setup::new(config, json!({}), Value::Null);
        for launch in [false, true] {
            let asked = json!({ "launch": launch });
            let answer = setup.own.answer("mcp-sign-in", &asked).await.unwrap().unwrap();
            assert_eq!(answer["home"], json!(setup.own.home));
            assert_eq!(answer["copilot"], copilot);
            // No Copilot is installed there.
            assert_eq!(answer["launch"]["error"].is_string(), copilot && launch, "{answer}");
        }
    }
}

#[tokio::test]
async fn after_a_sign_in_the_chat_hears_of_it_and_gets_its_message_again() {
    let setup = Setup::new(json!({}), json!({}), Value::Null);
    let sent: Arc<Mutex<Vec<SendMessageRequest>>> = Arc::default();
    let mut served = Registry::default();
    let to = sent.clone();
    served.register_unary(SEND_MESSAGE, move |request: SendMessageRequest| {
        let refused = request.text == "cannot be sent";
        to.lock().unwrap().push(request);
        async move {
            match refused {
                true => Err(ConnectError::new(crate::services::Code::NotFound, "no").into()),
                false => Ok(SendMessageResponse::default()),
            }
        }
    });
    let done = async |message: Option<&str>| {
        let entry = McpSignIns::default().add(RegisterMcpOAuthInput {
            request_id: Some("a".into()),
            server_name: "mine".into(),
            server_url: "https://mine.example/mcp".into(),
            process_id: Some("chat".into()),
            original_message: message.map(str::to_owned),
            ..Default::default()
        });
        setup.own.answer("mcp-sign-in-completed", &json!(entry)).await.unwrap().unwrap()
    };
    // Nothing takes messages yet.
    assert_eq!(done(Some("Hello")).await, false);
    assert!(setup.own.served.set(served).is_ok());
    let live = setup.own.chats.live_turns().begin("chat");
    let (_, mut lines) = live.follow();
    assert_eq!(done(Some("Hello")).await, true);
    let Some(Line::Event { event, .. }) = lines.recv().await else { panic!("no event") };
    assert_eq!(event.prop("type"), Js::str("mcp-oauth-completed"));
    assert_eq!(event.prop("mcpOAuth").prop("requestId"), Js::str("a"));
    assert_eq!(done(None).await, false);
    assert_eq!(done(Some("cannot be sent")).await, false);
    let sent = sent.lock().unwrap();
    assert_eq!(sent.len(), 2);
    assert_eq!((&*sent[0].chat_id, &*sent[0].text), ("chat", "Hello"));
    assert!(sent[0].delivery_only && sent[0].idempotency_key.starts_with("mcp-sign-in-a-"));
}
