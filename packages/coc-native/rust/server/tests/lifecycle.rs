//! The binary end to end, with `tests/fixtures/fake-coc.cjs` as the Node
//! child: argument passing, waiting for /api/health, exit-code propagation
//! and signal forwarding. Skipped when no `node` is on PATH (or in
//! COC_SERVER_NODE).

use std::io::{BufRead, BufReader, Read, Write};
use std::net::{IpAddr, TcpStream, UdpSocket};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, ExitStatus, Stdio};
use std::sync::mpsc;
use std::time::{Duration, Instant};

use coc_base::{service_owner, store_owner};
use coc_native_core::sqlite::{Database, Parameters, Row, Value};
use coc_native_core::store::process::insert_process;
use coc_native_core::store::schema;
use coc_server::services::ONLY_HERE;

const BIN: &str = env!("CARGO_BIN_EXE_coc-server");
const WAIT: Duration = Duration::from_secs(30);

fn node() -> Option<String> {
    let node = std::env::var("COC_SERVER_NODE").unwrap_or_else(|_| "node".into());
    let ok = Command::new(&node).arg("--version").stdout(Stdio::null()).status();
    if matches!(ok, Ok(status) if status.success()) {
        Some(node)
    } else {
        eprintln!("skipped: no node executable for the fake CoC server");
        None
    }
}

fn fixture() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/fake-coc.cjs")
}

struct Front {
    child: Child,
    lines: mpsc::Receiver<String>,
}

impl Front {
    fn start(node: &str, extra: &[&str], flags: &[&str]) -> Self {
        Self::start_with_env(node, extra, flags, &[])
    }

    fn start_with_env(node: &str, extra: &[&str], flags: &[&str], env: &[(&str, &str)]) -> Self {
        // The fake child opens no part, so all stay with it that can.
        let mut kept = coc_server::owner_defaults::switches(false);
        let stores = store_owner::ONLY_IN_SERVER.iter().map(|store| store.env_var());
        let services =
            service_owner::ONLY_IN_SERVER.iter().map(|name| service_owner::env_var(name));
        let ours: Vec<String> = stores.chain(services).collect();
        // What those need.
        let needed = [
            "SQLITE",
            "SETTINGS",
            "ACCOUNTS",
            "QUEUE",
            "CHAT_TIMERS",
            "AGENT_CATALOG",
            "SANDBOXES",
            "PEER_CHANNEL",
        ]
        .map(|store| format!("COC_STORE_OWNER_{store}"));
        kept.retain(|switch| {
            node != "no-such-node" && !needed.contains(switch) && !ours.contains(switch)
        });
        // Without Node every part is here, also those that read the user's own files.
        let home: &[&str] = if node == "no-such-node" { &["HOME", "USERPROFILE"] } else { &[] };
        let mut child = Command::new(BIN)
            .envs(home.iter().map(|name| (name, concat!(env!("CARGO_TARGET_TMPDIR"), "/home"))))
            .envs(kept.iter().map(|switch| (switch, "node")))
            .envs(env.iter().copied())
            .args(["--node", node])
            .args(if flags.contains(&"--host") { &[][..] } else { &["--port", "0"][..] })
            .arg("--entry")
            .arg(fixture())
            .args(flags)
            .arg("--")
            .args(extra)
            .stdin(if flags.contains(&"--forward-stdin") { Stdio::piped() } else { Stdio::null() })
            .stdout(Stdio::null())
            .stderr(Stdio::piped())
            .spawn()
            .unwrap();
        let (tx, lines) = mpsc::channel();
        let stderr = child.stderr.take().unwrap();
        std::thread::spawn(move || {
            for line in BufReader::new(stderr).lines().map_while(Result::ok) {
                let _ = tx.send(line);
            }
        });
        Self { child, lines }
    }

    /// Without a Node server; `node` names no program, so starting one would fail.
    fn without_node(flags: &[&str], env: &[(&str, &str)]) -> Self {
        let data = concat!(env!("CARGO_TARGET_TMPDIR"), "/without-node");
        let flags: Vec<&str> = ["--without-node"].iter().chain(flags).copied().collect();
        Self::start_with_env("no-such-node", &["--data-dir", data], &flags, env)
    }

    /// Waits for the stderr line starting with `prefix` and answers the rest.
    fn line(&self, prefix: &str) -> String {
        let deadline = Instant::now() + WAIT;
        loop {
            let left = deadline.saturating_duration_since(Instant::now());
            let line =
                self.lines.recv_timeout(left).unwrap_or_else(|_| panic!("no {prefix:?} line"));
            if let Some(rest) = line.strip_prefix(prefix) {
                return rest.to_owned();
            }
        }
    }

    fn port(&self) -> u16 {
        let url = self.line("[coc-server] listening on http://");
        url.rsplit(':').next().unwrap().parse().unwrap()
    }

    fn wait(&mut self) -> ExitStatus {
        let deadline = Instant::now() + WAIT;
        loop {
            if let Some(status) = self.child.try_wait().unwrap() {
                return status;
            }
            assert!(Instant::now() < deadline, "coc-server did not exit");
            std::thread::sleep(Duration::from_millis(20));
        }
    }
}

impl Drop for Front {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

/// A plain HTTP/1.1 GET with `Connection: close`; answers (status, body).
fn get(port: u16, path: &str) -> (u16, String) {
    get_from(IpAddr::from([127, 0, 0, 1]), port, path)
}

fn get_from(ip: IpAddr, port: u16, path: &str) -> (u16, String) {
    let mut stream = TcpStream::connect((ip, port)).unwrap();
    stream.set_read_timeout(Some(WAIT)).unwrap();
    write!(stream, "GET {path} HTTP/1.1\r\nHost: localhost:{port}\r\nConnection: close\r\n\r\n")
        .unwrap();
    let mut response = String::new();
    stream.read_to_string(&mut response).unwrap();
    let status = response[9..12].parse().unwrap();
    let body = response.split_once("\r\n\r\n").map(|(_, b)| b.to_owned()).unwrap_or_default();
    (status, body)
}

/// An open page: the `changes` of `EventService.Watch`.
struct Page {
    stream: TcpStream,
    heard: String,
}

impl Page {
    fn watch(port: u16, topics: &[&str]) -> Self {
        let changes = serde_json::json!({ "id": "c", "changes": { "topics": topics } });
        let message = serde_json::json!({ "subscriptions": [changes] }).to_string();
        let mut stream = TcpStream::connect(("127.0.0.1", port)).unwrap();
        stream.set_read_timeout(Some(WAIT)).unwrap();
        write!(
            stream,
            "POST /rpc/coc.v1.EventService/Watch HTTP/1.1\r\nHost: localhost:{port}\r\nContent-Type: application/connect+json\r\nContent-Length: {}\r\n\r\n",
            message.len() + 5
        )
        .unwrap();
        stream.write_all(&[0]).unwrap();
        stream.write_all(&u32::try_from(message.len()).unwrap().to_be_bytes()).unwrap();
        stream.write_all(message.as_bytes()).unwrap();
        Self { stream, heard: String::new() }
    }

    /// Waits for `text`, and forgets what came up to it.
    fn hears(&mut self, text: &str) {
        let mut buffer = [0; 4096];
        let started = Instant::now();
        loop {
            if let Some(at) = self.heard.find(text) {
                self.heard.drain(..at + text.len());
                return;
            }
            // Heartbeats come for ever.
            assert!(started.elapsed() < WAIT, "no {text}: {}", self.heard);
            let read = self.stream.read(&mut buffer);
            let read = read.unwrap_or_else(|error| panic!("no {text}: {error}: {}", self.heard));
            assert!(read > 0, "no {text}: {}", self.heard);
            self.heard.push_str(&String::from_utf8_lossy(&buffer[..read]));
        }
    }
}

/// A JSON POST with `Connection: close`; answers (status, body).
fn post_json(ip: IpAddr, port: u16, path: &str, body: &str) -> (u16, String) {
    let mut stream = TcpStream::connect((ip, port)).unwrap();
    stream.set_read_timeout(Some(WAIT)).unwrap();
    write!(
        stream,
        "POST {path} HTTP/1.1\r\nHost: localhost:{port}\r\nContent-Type: application/json\r\n\
         Content-Length: {}\r\nConnection: close\r\n\r\n{body}",
        body.len()
    )
    .unwrap();
    let mut response = String::new();
    stream.read_to_string(&mut response).unwrap();
    let status = response[9..12].parse().unwrap();
    let body = response.split_once("\r\n\r\n").map(|(_, b)| b.to_owned()).unwrap_or_default();
    (status, body)
}

const CHECK_CLAUDE_PROXY: &str = "/rpc/coc.v1.SettingService/CheckClaudeProxy";

/// `COC_SERVICE_OWNER_SETTING_SERVICE=server`: the front answers
/// CheckClaudeProxy for loopback clients (the fake child would 404) and
/// proxies everything else, including that method from other addresses.
#[test]
fn a_server_owned_service_is_answered_by_the_front() {
    let Some(node) = node() else { return };
    let mut front = Front::start_with_env(
        &node,
        &[],
        &["--host", "0.0.0.0", "--port", "0"],
        &[("COC_SERVICE_OWNER_SETTING_SERVICE", "server")],
    );
    let port = front.port();
    let line = front.line("[coc-server] answering here: ");
    // These are answered here whatever is switched on.
    let always = |method: &&str| {
        ONLY_HERE.contains(method)
            || [
                "Chat",
                "Comment",
                "Automation",
                "Event",
                "Extension",
                "File",
                "Git",
                "Peer",
                "Project",
                "PullRequest",
                "Sandbox",
                "Server",
                "WorkItem",
            ]
            .iter()
            .any(|service| method.starts_with(&format!("coc.v1.{service}Service/")))
            || method.contains("/schedules/")
            || method.contains("/api/admin/")
            || *method == "GET /api/raw"
    };
    let switched: Vec<_> = line.split(", ").filter(|method| !always(method)).collect();
    assert_eq!(
        switched,
        [
            "CheckAccountAccess",
            "CheckClaudeProxy",
            "CreateAccount",
            "DeleteAccount",
            "DeleteAccountSignIn",
            "GetAccountSignIn",
            "GetSettings",
            "ListAccounts",
            "UpdateAccount",
            "UpdateSettings"
        ]
        .map(|method| format!("coc.v1.SettingService/{method}"))
    );
    front.line("[coc-server] ready");
    let loopback = IpAddr::from([127, 0, 0, 1]);
    let (status, body) = post_json(loopback, port, CHECK_CLAUDE_PROXY, "{}");
    assert_eq!(status, 400, "{body}");
    assert_eq!(body, r#"{"code":"invalid_argument","message":"Enter the proxy address first."}"#);
    assert_eq!(post_json(loopback, port, "/rpc/coc.v1.SettingService/ListAccounts", "{}").0, 503);
    assert_eq!(get(port, "/argv").0, 200);
    if let Some(ip) = non_loopback_ip() {
        assert_eq!(post_json(ip, port, CHECK_CLAUDE_PROXY, "{}").0, 404, "Node gates other peers");
    }
    assert_eq!(get(port, "/exit?code=0").0, 200);
    assert_eq!(front.wait().code(), Some(0));
}

/// With the service kept in Node the same call reaches the child.
#[test]
fn a_service_kept_in_node_is_answered_by_the_child() {
    let Some(node) = node() else { return };
    let kept = [("COC_SERVICE_OWNER_PEER_SERVICE", "node")];
    let mut front = Front::start_with_env(&node, &[], &[], &kept);
    let port = front.port();
    front.line("[coc-server] ready");
    let peer = "/rpc/coc.v1.PeerService/Exchange";
    assert_eq!(post_json(IpAddr::from([127, 0, 0, 1]), port, peer, "{}").0, 404);
    assert_eq!(get(port, "/exit?code=0").0, 200);
    assert_eq!(front.wait().code(), Some(0));
}

/// Turns taken from this queue get their tools here, or nowhere.
#[test]
fn queue_turns_need_the_agents_tools_here() {
    let Some(node) = node() else { return };
    for turns in ["COC_TURN_OWNER_COPILOT", "COC_TURN_OWNER_CLAUDE"] {
        let owners = ["COC_STORE_OWNER_SQLITE", "COC_STORE_OWNER_QUEUE", turns];
        let mut front =
            Front::start_with_env(&node, &[], &[], &owners.map(|owner| (owner, "server")));
        assert!(front.line("[coc-server] ").contains("needs COC_STORE_OWNER_AGENT_TOOLS=server"));
        assert_eq!(front.wait().code(), Some(2), "{turns}");
    }
}

/// A bad service owner stops the start before anything listens.
#[test]
fn a_bad_service_owner_stops_the_start() {
    let Some(node) = node() else { return };
    for (value, message) in [
        (("COC_SERVICE_OWNER_SETTING_SERVICE", "rust"), "is not a service owner"),
        (("COC_SERVICE_OWNER_PEER_SERVICE", "server"), "has no handler for that service"),
        (("COC_SERVICE_OWNER_COMMENT_SERVICE", "node"), "only coc-server has this service"),
        (
            ("COC_SERVICE_OWNER_MESSAGING_SERVICE", "server"),
            "needs COC_STORE_OWNER_TEAMS_CHATS=server",
        ),
        (("COC_STORE_OWNER_COMMENTS", "rust"), "is not a store owner"),
    ] {
        let mut front = Front::start_with_env(&node, &[], &[], &[value]);
        assert!(front.line("[coc-server] ").contains(message), "{value:?}");
        assert_eq!(front.wait().code(), Some(2), "{value:?}");
    }
}

#[test]
fn proxies_to_the_child_and_exits_with_its_code() {
    let Some(node) = node() else { return };
    let mut front = Front::start(&node, &["-d", "some dir", "--mcp"], &[]);
    let port = front.port();
    front.line("[coc-server] ready");
    let (status, body) = get(port, "/argv");
    assert_eq!(status, 200);
    assert!(body.contains(r#""args":["serve","-p","#), "{body}");
    assert!(body.contains(r#""-H","127.0.0.1","--no-open","-d","some dir","--mcp"]"#), "{body}");
    assert!(body.contains(&format!(r#""host":"localhost:{port}""#)), "Host is kept: {body}");
    assert!(body.contains(r#""forwardedFor":"127.0.0.1""#), "{body}");
    assert!(body.contains(r#""secretLength":64,"marked":true"#), "{body}");
    assert!(body.contains(&format!(r#""host":"127.0.0.1","port":"{port}""#)), "{body}");
    assert_eq!(get(port, "/exit?code=7").0, 200);
    assert_eq!(front.wait().code(), Some(7));
}

#[test]
fn requests_during_start_up_wait_for_health() {
    let Some(node) = node() else { return };
    let mut front = Front::start(&node, &["--health-delay-ms", "1500"], &[]);
    let port = front.port();
    let started = Instant::now();
    let (status, body) = get(port, "/api/health");
    assert_eq!(status, 200, "{body}");
    assert!(started.elapsed() >= Duration::from_millis(500), "held until the child was healthy");
    // Stop the child through the proxy: on Windows, killing coc-server would
    // leave it running.
    assert_eq!(get(port, "/exit?code=0").0, 200);
    assert_eq!(front.wait().code(), Some(0));
}

#[test]
fn a_child_that_dies_at_start_ends_the_front_with_its_code() {
    let Some(node) = node() else { return };
    let mut front = Front::start(&node, &["--exit-now", "3"], &[]);
    assert_eq!(front.wait().code(), Some(3));
}

#[test]
fn a_child_that_never_gets_healthy_is_stopped() {
    let Some(node) = node() else { return };
    // The timeout counts from the child's spawn: give Node, on a busy runner,
    // time to start and set its SIGTERM handler, so 43 proves a clean stop.
    let mut front =
        Front::start(&node, &["--health-delay-ms", "600000"], &["--ready-timeout", "5"]);
    front.line("[coc-server] the Node server did not answer /api/health");
    let status = front.wait();
    assert!(!status.success());
    #[cfg(unix)]
    assert_eq!(status.code(), Some(43), "the child got SIGTERM");
}

/// The front proxies only to a server that knows its secret, never to
/// whichever one answers on a loopback port.
#[test]
fn a_server_without_the_secret_never_counts_as_the_child() {
    let Some(node) = node() else { return };
    let mut front = Front::start(&node, &["--secret", "other"], &["--ready-timeout", "2"]);
    let next = || front.line("[coc-server] ");
    assert!(next().starts_with("listening on"));
    let line = next();
    assert!(line.starts_with("the Node server did not answer /api/health"), "{line}");
    assert!(!front.wait().success());
}

#[cfg(unix)]
#[test]
fn sigterm_and_sigint_are_forwarded_to_the_child() {
    let Some(node) = node() else { return };
    for (signal, code) in [(libc::SIGTERM, 43), (libc::SIGINT, 42)] {
        let mut front = Front::start(&node, &[], &[]);
        front.port();
        front.line("[coc-server] ready");
        // SAFETY: kill(2) on our own unreaped child.
        assert_eq!(unsafe { libc::kill(front.child.id() as libc::pid_t, signal) }, 0);
        assert_eq!(front.wait().code(), Some(code), "signal {signal}");
    }
}

#[test]
fn runs_without_node_and_says_what_is_missing() {
    let front = Front::without_node(&[], &[]);
    let port = front.port();
    front.line("[coc-server] ready, without Node");
    let left = front.line("[coc-server] missing is what these leave to Node: ");
    assert!(left.contains("COC_STORE_OWNER_PAIRINGS"), "{left}");
    // Nobody set these either: they are coc-server's by default.
    for switch in coc_server::owner_defaults::switches(true) {
        assert!(!left.split(", ").any(|name| name == switch), "{switch}: {left}");
    }

    let (status, body) = get(port, "/api/repos/no-such-address");
    assert_eq!(status, 404);
    assert!(body.contains("API route not found: /api/repos/no-such-address"), "{body}");

    let localhost = IpAddr::from([127, 0, 0, 1]);
    let (status, body) = post_json(localhost, port, "/some/page/secret-name", "{}");
    assert_eq!(status, 501);
    assert!(body.contains("runs without Node, which POST /some/page still needs"), "{body}");
    assert_eq!(front.line("[coc-server] missing without Node: POST /some/page"), "");

    let method = "coc.v1.ServerService/ListDevices";
    let (status, body) = post_json(localhost, port, &format!("/rpc/{method}"), "{}");
    assert_eq!(status, 501);
    assert!(body.contains(r#""code":"unimplemented""#), "{body}");
    assert!(body.contains(&format!("runs without Node, which {method} still needs")), "{body}");
}

/// Other CoC servers reach this one without Node: the event channel opens at
/// the start, and what they send is handled here.
#[test]
fn takes_other_servers_events_without_node() {
    let dir = tempfile::tempdir().unwrap();
    let data = dir.path().to_str().unwrap();
    let env =
        [("COC_STORE_OWNER_PEER_CHANNEL", "server"), ("COC_STORE_OWNER_REMOTE_SERVERS", "server")];
    let front =
        Front::start_with_env("no-such-node", &["--data-dir", data], &["--without-node"], &env);
    let port = front.port();
    front.line("[coc-server] ready, without Node");
    assert!(dir.path().join("peer-channel.db").is_file());

    let event = |id: &str, kind: &str, payload: &str, seq: u32| serde_json::json!({ "id": id, "type": kind, "payloadJson": payload, "seq": seq.to_string(), "epoch": "e" });
    let deliver = serde_json::json!({
        "from": "there",
        "events": [
            event("1", "project.message.check", r#"{"project":"no-such-project"}"#, 1),
            event("2", "project.message", r#"{"project":"p"}"#, 2),
            event("3", "something.newer", "{}", 3),
        ],
    });
    let localhost = IpAddr::from([127, 0, 0, 1]);
    let path = "/rpc/coc.v1.PeerService/Deliver";
    let (status, body) = post_json(localhost, port, path, &deliver.to_string());
    assert_eq!(status, 200, "{body}");
    // Refusals are answers, so the sender sends none of them again.
    assert_eq!(body.matches(r#""accepted":true"#).count(), 3, "{body}");
    assert!(body.contains("The project has no project chat that can take messages."), "{body}");
    assert!(body.contains("malformed project message"), "{body}");
    assert!(!body.contains("without Node"), "{body}");
}

#[test]
fn a_part_left_to_node_stops_a_start_without_node() {
    for switch in ["COC_STORE_OWNER_TURN_AFTER", "COC_STORE_OWNER_WHATSAPP"] {
        let mut front = Front::without_node(&[], &[(switch, "node")]);
        let error = front.line("[coc-server] CoC can't start: this CoC server runs without Node");
        assert!(error.ends_with(&format!("Remove {switch}")), "{error}");
        assert_eq!(front.wait().code(), Some(78));
    }
}

/// The settings say whether `/mcp` is on, and `--mcp` has it on whatever they say.
#[test]
fn serves_mcp_without_node() {
    let data = tempfile::tempdir().unwrap();
    std::fs::write(data.path().join("config.yaml"), "features:\n  mcpServer: false\n").unwrap();
    let data = data.path().to_str().unwrap();
    for (option, status) in [(None, 404), (Some("--mcp"), 405)] {
        let options: Vec<&str> = ["--data-dir", data].into_iter().chain(option).collect();
        let front = Front::start_with_env("no-such-node", &options, &["--without-node"], &[]);
        let port = front.port();
        front.line("[coc-server] ready, without Node");
        let (given, body) = get(port, "/mcp");
        assert_eq!(given, status, "{option:?}: {body}");
    }
}

/// The settings, the chats and the dashboard come from the data folder with no
/// first call of Node's.
#[test]
fn opens_its_data_folder_without_node() {
    let dir = tempfile::tempdir().unwrap();
    let lib = dir.path().join("lib");
    let dist = lib.join("coc").join("dist");
    let dashboard = dist.join("server").join("spa").join("client").join("dist");
    std::fs::create_dir_all(&dashboard).unwrap();
    std::fs::write(dashboard.join("bundle.js"), "let page;").unwrap();
    std::fs::write(dashboard.join("bundle.css"), "body {}").unwrap();
    let modules = lib.join("node_modules").join("@plusplusoneplusplus");
    let shipped = modules.join("forge").join("resources").join("bundled-skills").join("grill-me");
    std::fs::create_dir_all(&shipped).unwrap();
    std::fs::write(shipped.join("SKILL.md"), "---\nname: grill-me\n---\n").unwrap();
    let data = dir.path().join("data");
    std::fs::create_dir(&data).unwrap();
    std::fs::write(data.join("config.yaml"), "serve:\n  serverName: Lab\n").unwrap();
    let account = r#"{"id":"github:github.com/me","provider":"github","host":"github.com","login":"me","source":"pat","addedAt":"2026-01-01T00:00:00.000Z"}"#;
    let accounts = format!(r#"{{"version":1,"accounts":[{account}]}}"#);
    std::fs::write(data.join("accounts.json"), accounts).unwrap();
    let old_paste = data.join("repos").join("gone").join("paste-context").join("a.txt");
    std::fs::create_dir_all(old_paste.parent().unwrap()).unwrap();
    let day = Duration::from_secs(24 * 60 * 60);
    let pasted = std::fs::File::create(&old_paste).unwrap();
    pasted.set_modified(std::time::SystemTime::now() - day).unwrap();
    drop(pasted);
    let outputs = data.join("repos").join("ws").join("outputs");
    std::fs::create_dir_all(&outputs).unwrap();
    for chat in ["kept", "gone"] {
        std::fs::write(outputs.join(format!("{chat}.md")), "output").unwrap();
    }
    let database = Database::open(data.join("processes.db").to_str().unwrap(), false).unwrap();
    schema::initialize(&database).unwrap();
    let chat: Row = [
        ("id", "kept"),
        ("workspace_id", "ws"),
        ("status", "completed"),
        ("type", "chat"),
        ("start_time", "2026-01-01T00:00:00.000Z"),
        ("last_event_at", "2026-01-01T00:00:00.000Z"),
    ]
    .map(|(column, value)| (column.to_owned(), Value::Text(value.to_owned())))
    .into_iter()
    .collect();
    insert_process(&database, &chat, &[]).unwrap();
    drop(database);
    let script = dist.join("index.js");
    std::fs::write(&script, "").unwrap();
    // An installed `coc` is a link to it.
    #[cfg(unix)]
    let entry = {
        let link = dir.path().join("bin").join("coc");
        std::fs::create_dir(link.parent().unwrap()).unwrap();
        std::os::unix::fs::symlink(&script, &link).unwrap();
        link
    };
    #[cfg(not(unix))]
    let entry = script;
    let front = Front::start_with_env(
        "no-such-node",
        &["--data-dir", data.to_str().unwrap()],
        &["--without-node", "--entry", entry.to_str().unwrap()],
        &[
            ("COC_STORE_OWNER_SETTINGS", "server"),
            ("COC_STORE_OWNER_SQLITE", "server"),
            ("COC_STORE_OWNER_WEB_PAGES", "server"),
            ("COC_STORE_OWNER_SCHEDULES", "server"),
            ("COC_STORE_OWNER_CANVAS_EXTENSIONS", "server"),
            ("COC_SERVICE_OWNER_SERVER_SERVICE", "server"),
            ("COC_SERVICE_OWNER_SETTING_SERVICE", "server"),
            ("COC_SERVICE_OWNER_PROJECT_SERVICE", "server"),
            ("COC_SERVICE_OWNER_FILE_SERVICE", "server"),
            ("COC_STORE_OWNER_GIT_OPS", "server"),
            ("COC_STORE_OWNER_NOTES_SYNC", "server"),
            ("COC_STORE_OWNER_AGENT_CATALOG", "server"),
            ("COC_STORE_OWNER_QUEUE", "server"),
            ("COC_SERVICE_OWNER_GIT_SERVICE", "server"),
            ("COC_SERVICE_OWNER_EVENT_SERVICE", "server"),
        ],
    );
    let port = front.port();
    assert_eq!(front.line("[coc-server] data folder: "), data.display().to_string());
    front.line("[coc-server] ready, without Node");
    let (status, page) = get(port, "/");
    assert_eq!(status, 200, "{page}");
    assert!(page.contains("Lab"), "{page}");
    assert!(data.join("processes.db").is_file());

    let localhost = IpAddr::from([127, 0, 0, 1]);
    let ask = |method: &str, request: &str| {
        let path = format!("/rpc/coc.v1.{method}");
        let (status, body) = post_json(localhost, port, &path, request);
        assert_eq!(status, 200, "{method}: {body}");
        serde_json::from_str::<serde_json::Value>(&body).unwrap()
    };
    let server = ask("ServerService/GetServer", "{}")["server"].take();
    assert_eq!((&server["name"], &server["version"]), (&"Lab".into(), &"dev".into()));
    assert_eq!(server["dataDir"], data.to_str().unwrap());
    let methods = server["methods"].as_array().unwrap();
    assert!(methods.contains(&"coc.v1.ServerService/GetServer".into()), "{methods:?}");
    let settings =
        ask("SettingService/GetSettings", r#"{"scope":{"kind":"SETTING_SCOPE_KIND_SERVER"}}"#);
    assert_eq!(settings["values"]["serve"]["serverName"], "Lab", "{settings}");

    let mut page = Page::watch(port, &["repos", "notes", "tasks"]);
    page.hears(r#""synced":true"#);

    let folder = dir.path().join("repo");
    let init = Command::new("git").args(["init", "-q"]).arg(&folder).status();
    assert!(init.unwrap().success());
    std::fs::write(folder.join("a.txt"), "hi").unwrap();
    let remote = "https://github.com/me/repo.git";
    let create = serde_json::json!({ "rootPath": folder, "remoteUrl": remote });
    let repo = ask("ProjectService/CreateRepo", &create.to_string())["repo"].take();
    let status = ask("GitService/GetStatus", &format!(r#"{{"repoId":{}}}"#, repo["id"]));
    assert_eq!(status["changes"][0]["path"], "a.txt", "{status}");
    assert_eq!(status["rootPath"], repo["rootPath"]);
    let root = serde_json::json!({ "kind": "ROOT_KIND_REPO", "id": repo["id"] });
    let file = serde_json::json!({ "root": root, "path": "a.txt" });
    assert_eq!(ask("FileService/GetFile", &file.to_string())["content"], "hi");
    let id = repo["id"].as_str().unwrap();
    let address = format!("/api/raw?root=repo&id={id}&download=1&path=a.txt");
    assert_eq!(get(port, &address), (200, "hi".into()));

    // Open pages hear of the repo, and of its notes and tasks when files change.
    let of_repo = format!(r#""workspaceIds":["{id}"]"#);
    page.hears(&format!(r#"{{"topic":"repos",{of_repo}}}"#));
    for (file, changed) in [
        ("notes/plan.md", format!(r#"{{"topic":"notes",{of_repo}"#)),
        ("tasks/one.md", format!(r#"{{"topic":"tasks",{of_repo}"#)),
    ] {
        let file = data.join("repos").join(id).join(file);
        std::fs::create_dir_all(file.parent().unwrap()).unwrap();
        std::fs::write(file, "text").unwrap();
        page.hears(&changed);
    }

    // Git's credential helper learns of the repo before the call is answered.
    let roots = std::fs::read_to_string(data.join("accounts-git-roots.json")).unwrap();
    assert!(roots.contains(&format!(r#""repoId":{}"#, repo["id"])), "{roots}");
    assert!(!old_paste.exists());
    assert!(outputs.join("kept.md").exists());
    assert!(!outputs.join("gone.md").exists(), "its chat is gone");

    // The log is where Node's is.
    let log = std::fs::read_to_string(data.join("logs").join("coc-service.ndjson")).unwrap();
    assert!(log.contains(r#""component":"coc-server","msg":"data folder: "#), "{log}");

    let (status, health) = get(port, "/api/health");
    assert_eq!(status, 200, "{health}");
    let health: serde_json::Value = serde_json::from_str(&health).unwrap();
    // The workspaces that are there without a repo, and the skills CoC ships.
    let all = ask("ProjectService/ListRepos", r#"{"all":true}"#);
    let ids: Vec<_> = all["repos"].as_array().unwrap().iter().map(|repo| &repo["id"]).collect();
    for id in ["global-workspace-00", "my_work"] {
        assert!(ids.contains(&&serde_json::Value::from(id)), "{ids:?}");
    }
    assert!(data.join("global-workspace").is_dir());
    assert!(!data.join("repos").join("my_work").join("notes").exists(), "My Work is off");
    let appears = |file: &Path| {
        let started = Instant::now();
        while !file.is_file() {
            assert!(started.elapsed() < Duration::from_secs(20), "no {}", file.display());
            std::thread::sleep(Duration::from_millis(20));
        }
    };
    appears(&data.join("skills").join("grill-me").join("SKILL.md"));
    let turn_on =
        r#"{"scope":{"kind":"SETTING_SCOPE_KIND_SERVER"},"values":{"myWork.enabled":true}}"#;
    ask("SettingService/UpdateSettings", turn_on);
    appears(&data.join("repos").join("my_work").join("notes").join("Action Items.md"));

    assert_eq!((&health["status"], &health["processCount"]), (&"ok".into(), &1.into()));
    assert_eq!(health["serverIdentity"], server["identity"]);

    // A call that only Node answers says so.
    let method = "coc.v1.ServerService/ListDevices";
    let (status, body) = post_json(localhost, port, &format!("/rpc/{method}"), "{}");
    assert_eq!(status, 501, "{body}");
    assert!(body.contains(&format!("{method} still needs")), "{body}");

    // What this server asks itself is not for its clients.
    for path in ["query/data-dir", "stream/changes"] {
        let path = format!("/__coc_internal/v1/{path}");
        let (status, body) = post_json(localhost, port, &path, "{}");
        assert_eq!(status, 501, "{body}");
    }

    // A wipe deletes the chats and repos, and open pages hear of it.
    let mut page = Page::watch(port, &["schedules", "queue", "chats"]);
    page.hears(r#""synced":true"#);
    let deleted = ask("ServerService/WipeData", "{}")["deleted"].take();
    assert_eq!(deleted["processes"], "1", "{deleted}");
    assert!(deleted.get("errors").is_none(), "{deleted}");
    page.hears(r#""topic":"schedules""#);
    let all = ask("ProjectService/ListRepos", r#"{"all":true}"#);
    assert!(!all.to_string().contains(folder.to_str().unwrap()), "{all}");
}

#[test]
fn a_config_file_it_cannot_read_stops_a_start_without_node() {
    let dir = tempfile::tempdir().unwrap();
    std::fs::write(dir.path().join("config.yaml"), "serve: [").unwrap();
    let data = dir.path().to_str().unwrap();
    let mut front =
        Front::start_with_env("no-such-node", &["--data-dir", data], &["--without-node"], &[]);
    front.line("[coc-server] CoC can't start: ");
    assert_eq!(front.wait().code(), Some(78));
}

/// The tokens of another Dev Tunnel profile are still Node's to make.
#[test]
fn another_dev_tunnel_profile_leaves_phones_unpaired_without_node() {
    let env = [("COC_STORE_OWNER_PAIRINGS", "server"), ("SHORTCUTS_PROFILE", "other.json")];
    let front = Front::without_node(&[], &env);
    front.line("[devices] phones cannot pair: SHORTCUTS_PROFILE names another Dev Tunnel profile");
    front.line("[coc-server] ready, without Node");
}

#[test]
fn a_control_channel_that_ends_stops_a_server_without_node() {
    let mut front = Front::without_node(&["--forward-stdin"], &[]);
    front.line("[coc-server] ready");
    drop(front.child.stdin.take());
    assert_eq!(front.wait().code(), Some(0));
}

#[cfg(unix)]
#[test]
fn a_signal_stops_a_server_without_node() {
    let mut front = Front::without_node(&[], &[]);
    front.line("[coc-server] ready");
    // SAFETY: signals this test's own child.
    unsafe { libc::kill(front.child.id() as libc::pid_t, libc::SIGTERM) };
    assert_eq!(front.wait().code(), Some(0));
}

/// This machine's address on its default route, if it has one (no packet is
/// sent: connecting a UDP socket only picks the source address).
fn non_loopback_ip() -> Option<IpAddr> {
    let socket = UdpSocket::bind("0.0.0.0:0").ok()?;
    socket.connect("192.0.2.1:9").ok()?;
    let ip = socket.local_addr().ok()?.ip();
    (!ip.is_loopback() && !ip.is_unspecified()).then_some(ip)
}

/// A wildcard bind serves clients on other addresses, and the child learns
/// their real address from the front.
#[test]
fn serves_non_loopback_clients_with_their_address() {
    let Some(node) = node() else { return };
    let Some(ip) = non_loopback_ip() else {
        eprintln!("skipped: no non-loopback address on this machine");
        return;
    };
    let mut front = Front::start(&node, &[], &["--host", "0.0.0.0", "--port", "0"]);
    let port = front.port();
    front.line("[coc-server] ready");
    let (status, body) = get_from(ip, port, "/argv");
    assert_eq!(status, 200, "{body}");
    assert!(body.contains(&format!(r#""forwardedFor":"{ip}""#)), "{body}");
    assert!(body.contains(r#""marked":true"#), "{body}");
    assert!(body.contains(&format!(r#""host":"0.0.0.0","port":"{port}""#)), "{body}");
    assert_eq!(get(port, "/exit?code=0").0, 200);
    assert_eq!(front.wait().code(), Some(0));
}

/// The child reaches the internal channel on `COC_FRONT_INTERNAL_PORT` with
/// its `COC_FRONT_SECRET`, and with nothing else; the channel is not on the
/// public port.
#[test]
fn the_child_reaches_the_internal_channel_with_its_secret_only() {
    let Some(node) = node() else { return };
    let mut front = Front::start(&node, &[], &[]);
    let port = front.port();
    front.line("[coc-server] ready");
    let (_, argv) = get(port, "/argv");
    let internal: u16 = argv
        .split(r#""internalPort":""#)
        .nth(1)
        .and_then(|rest| rest.split('"').next())
        .and_then(|n| n.parse().ok())
        .unwrap_or_else(|| panic!("no internal port in {argv}"));
    assert_ne!(internal, port);

    let (status, body) = get(port, "/internal?path=/__coc_internal/v1/ping&auth=good");
    assert_eq!(status, 200, "{body}");
    assert!(body.contains(r#""status":200,"version":"1""#), "{body}");
    assert!(body.contains(r#"\"protocol\":1"#), "{body}");
    for auth in ["bad", "none"] {
        let (_, body) = get(port, &format!("/internal?path=/__coc_internal/v1/ping&auth={auth}"));
        assert!(body.contains(r#""status":401"#), "{auth}: {body}");
        assert!(body.contains("unauthenticated"), "{auth}: {body}");
    }
    let (_, body) =
        get(port, "/internal?path=/__coc_internal/v1/store/notes_index/search&auth=good");
    assert!(body.contains(r#""status":404"#), "no store is served yet: {body}");
    // The test process has no secret either.
    let (status, body) = get(internal, "/__coc_internal/v1/ping");
    assert_eq!(status, 401, "{body}");
    // On the public port the path is the Node server's, as any other.
    assert_eq!(get(port, "/__coc_internal/v1/ping").0, 404);

    assert_eq!(get(port, "/exit?code=0").0, 200);
    assert_eq!(front.wait().code(), Some(0));
}

/// `--forward-stdin`: the parent's lines reach the child, and the end of the
/// parent's stdin ends the child's.
#[test]
fn forwards_stdin_to_the_child() {
    let Some(node) = node() else { return };
    let mut front = Front::start(&node, &["--stdin-commands"], &["--forward-stdin"]);
    front.port();
    front.line("[coc-server] ready");
    let mut stdin = front.child.stdin.take().unwrap();
    stdin.write_all(b"hello\nexit 9\n").unwrap();
    stdin.flush().unwrap();
    assert_eq!(front.wait().code(), Some(9));

    let mut front = Front::start(&node, &["--stdin-commands"], &["--forward-stdin"]);
    front.port();
    front.line("[coc-server] ready");
    drop(front.child.stdin.take());
    assert_eq!(front.wait().code(), Some(45), "stdin's end reaches the child");
}

/// `RestartServer` under the serve loop: the loop is asked to build, and both
/// servers keep running until it stops them.
#[cfg(unix)]
#[test]
fn a_restart_asks_the_serve_loop_to_build_first() {
    let Some(node) = node() else { return };
    let script = "trap 'exit 7' USR1; echo ready; while :; do sleep 0.05; done";
    let mut serve_loop =
        Command::new("sh").args(["-c", script]).stdout(Stdio::piped()).spawn().unwrap();
    let mut ready = String::new();
    BufReader::new(serve_loop.stdout.as_mut().unwrap()).read_line(&mut ready).unwrap();
    let pid = serve_loop.id().to_string();
    let env = [
        ("COC_SERVICE_OWNER_SERVER_SERVICE", "server"),
        ("COC_SERVE_LOOP_PID_VIA_FRONT", pid.as_str()),
    ];
    let mut front = Front::start_with_env(&node, &[], &[], &env);
    let port = front.port();
    front.line("[coc-server] ready");
    let (_, argv) = get(port, "/argv");
    assert!(argv.contains(&format!("\"serveLoop\":\"{pid}\"")), "{argv}");

    let restart = "/rpc/coc.v1.ServerService/RestartServer";
    let localhost = IpAddr::from([127, 0, 0, 1]);
    assert_eq!(post_json(localhost, port, restart, "{}"), (200, "{}".to_owned()));
    assert_eq!(serve_loop.wait().unwrap().code(), Some(7), "the loop got the signal");
    assert_eq!(get(port, "/argv").0, 200, "the server still runs");
    assert_eq!(get(port, "/exit?code=0").0, 200);
    assert_eq!(front.wait().code(), Some(0));
}

/// A parent that kills coc-server (the desktop app's force quit; on Windows
/// a kill is all there is) takes the child with it: its stdin ends.
#[cfg(unix)]
#[test]
fn a_killed_front_does_not_leave_the_child_running() {
    let Some(node) = node() else { return };
    let mut front = Front::start(&node, &["--stdin-commands"], &["--forward-stdin"]);
    let port = front.port();
    front.line("[coc-server] ready");
    let (_, body) = get(port, "/argv");
    let pid: libc::pid_t = body
        .split("\"pid\":")
        .nth(1)
        .and_then(|rest| rest.split(',').next())
        .and_then(|n| n.parse().ok())
        .unwrap_or_else(|| panic!("no pid in {body}"));
    front.child.kill().unwrap();
    front.child.wait().unwrap();
    let deadline = Instant::now() + WAIT;
    while alive(pid) {
        assert!(Instant::now() < deadline, "the child outlived coc-server");
        std::thread::sleep(Duration::from_millis(20));
    }
}

#[test]
fn a_chat_database_it_cannot_move_stops_the_start_with_the_reason_last() {
    let Some(node) = node() else { return };
    let folder = tempfile::tempdir().unwrap();
    let chats = folder.path().join("processes.db");
    let damaged = "not a database. ".repeat(1024);
    std::fs::write(&chats, &damaged).unwrap();
    let mut front =
        Front::start_with_env(&node, &["--open-chats", folder.path().to_str().unwrap()], &[], &[]);
    let reason = front.line("[coc-server] CoC can't start: ");
    assert!(reason.contains("Your chats are unchanged"), "{reason}");
    assert_eq!(front.wait().code(), Some(78));
    assert_eq!(front.lines.recv_timeout(WAIT).ok(), None);
    assert_eq!(std::fs::read_to_string(&chats).unwrap(), damaged);
    assert!(!folder.path().join("processes.db.before-rust").exists());
}

/// The chat database that the desktop app 3.5.91, the last release that kept it
/// in Node, wrote: chats and queued tasks made through its API, and 40 older
/// chats with tool calls put into its tables.
fn release_database(node: &str) -> tempfile::TempDir {
    let folder = tempfile::tempdir().unwrap();
    let packed =
        concat!(env!("CARGO_MANIFEST_DIR"), "/tests/fixtures/release-3.5.91.db.gz").to_owned();
    let unpack = "const [, from, to] = process.argv; const fs = require('fs');\
                  fs.writeFileSync(to, require('zlib').gunzipSync(fs.readFileSync(from)))";
    let to = folder.path().join("processes.db");
    let unpacked = Command::new(node).args(["-e", unpack, &packed]).arg(to).status().unwrap();
    assert!(unpacked.success());
    folder
}

/// Every row of every table, the search index's own ones too.
fn rows(database: &Path) -> Vec<String> {
    let database = Database::open(database, false).unwrap();
    let all = |sql: &str| database.prepare(sql).all(&Parameters::None).unwrap();
    let tables = all("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name");
    let mut rows = Vec::new();
    for table in tables {
        let Value::Text(name) = &table["name"] else { panic!("a table without a name") };
        let found = all(&format!("SELECT * FROM \"{name}\""));
        rows.extend(found.iter().map(|row| format!("{name}: {row:?}")));
    }
    database.close().unwrap();
    rows
}

fn open_chats(node: &str, folder: &Path, env: &[(&str, &str)]) -> Front {
    Front::start_with_env(node, &["--open-chats", folder.to_str().unwrap()], &[], env)
}

const MOVING: &str = "[coc-server] moving the chat database: ";

#[test]
fn the_last_release_s_chats_move_without_a_switch() {
    let Some(node) = node() else { return };
    let folder = release_database(&node);
    let chats = folder.path().join("processes.db");
    let before = rows(&chats);
    assert!(before.len() > 700, "{}", before.len());
    let start = || {
        let mut front = open_chats(&node, folder.path(), &[]);
        let port = front.port();
        let mut said = Vec::new();
        loop {
            let line = front.lines.recv_timeout(WAIT).unwrap();
            if line.starts_with("[coc-server] ready") {
                break;
            }
            said.push(line);
        }
        // The child opens the chats while it gets ready.
        while !folder.path().join("chat-database-move.json").exists() {
            std::thread::sleep(Duration::from_millis(20));
        }
        assert_eq!(get(port, "/exit?code=0").0, 200);
        assert_eq!(front.wait().code(), Some(0));
        said.extend(front.lines.iter());
        said.iter().any(|line| line.starts_with(MOVING))
    };
    assert!(start(), "the first start moves them");
    assert_eq!(rows(&chats), before);
    let backup = folder.path().join("processes.db.before-rust");
    assert_eq!(rows(&backup), before);
    assert!(!start(), "a later start does not");
    assert_eq!(rows(&chats), before);
}

#[test]
fn chats_kept_in_node_do_not_move() {
    let Some(node) = node() else { return };
    let folder = release_database(&node);
    let mut front = open_chats(&node, folder.path(), &[("COC_STORE_OWNER_SQLITE", "node")]);
    // Schedules and more are only here and need them, so the start refuses.
    assert!(front.line("[coc-server] ").contains("needs COC_STORE_OWNER_SQLITE=server"));
    assert_eq!(front.wait().code(), Some(2));
    let files: Vec<_> = std::fs::read_dir(folder.path()).unwrap().collect();
    assert_eq!(files.len(), 1, "{files:?}");
}

/// A power cut at any moment of the move: the next start does it again.
#[test]
fn a_killed_move_loses_nothing() {
    let Some(node) = node() else { return };
    let before = rows(&release_database(&node).path().join("processes.db"));
    for wait in [0, 1, 2, 4, 8, 16, 32] {
        let folder = release_database(&node);
        let mut front = open_chats(&node, folder.path(), &[]);
        front.line(MOVING);
        std::thread::sleep(Duration::from_millis(wait));
        front.child.kill().unwrap();
        front.child.wait().unwrap();
        let moved = folder.path().join("chat-database-move.json");
        let mut front = open_chats(&node, folder.path(), &[]);
        let port = front.port();
        front.line("[coc-server] ready");
        let deadline = Instant::now() + WAIT;
        while !moved.exists() {
            assert!(Instant::now() < deadline, "the move was not finished ({wait} ms)");
            std::thread::sleep(Duration::from_millis(20));
        }
        assert_eq!(get(port, "/exit?code=0").0, 200);
        assert_eq!(front.wait().code(), Some(0));
        assert_eq!(rows(&folder.path().join("processes.db")), before, "{wait} ms");
        assert_eq!(rows(&folder.path().join("processes.db.before-rust")), before, "{wait} ms");
        assert!(!folder.path().join("processes.db.before-rust.part").exists(), "{wait} ms");
    }
}

/// Whether `pid` runs. A dead child of a parent that never reaps it (a
/// container's PID 1) stays a zombie, which counts as dead.
#[cfg(unix)]
fn alive(pid: libc::pid_t) -> bool {
    // SAFETY: kill(2) with signal 0 only checks that the process exists.
    if unsafe { libc::kill(pid, 0) } != 0 {
        return false;
    }
    match std::fs::read_to_string(format!("/proc/{pid}/stat")) {
        Ok(stat) => stat.rsplit(')').next().is_some_and(|rest| !rest.trim_start().starts_with('Z')),
        Err(_) => !cfg!(target_os = "linux"),
    }
}
