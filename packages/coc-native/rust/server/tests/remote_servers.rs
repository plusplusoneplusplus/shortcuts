//! With `COC_STORE_OWNER_REMOTE_SERVERS=server` the front keeps the remote
//! servers and runs their `ssh` and `devtunnel` children, here scripts. The
//! remote CoC is a small HTTP server on the port they would forward. The
//! connection rules are tested in coc-native-core.
#![cfg(unix)]

mod common;

use std::convert::Infallible;
use std::os::unix::fs::PermissionsExt;
use std::path::Path;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use bytes::Bytes;
use coc_server::chat_database::ChatDatabase;
use coc_server::remote_servers::{Options, RemoteServers};
use common::Front;
use http_body_util::Full;
use hyper::{Response, StatusCode};
use hyper_util::rt::TokioIo;
use serde_json::{json, Value};
use tokio::net::TcpListener;

/// A CoC on a local port with this identity, which a test can change.
struct Remote {
    port: u16,
    identity: Arc<Mutex<&'static str>>,
    asked: Arc<Mutex<Vec<String>>>,
}

impl Remote {
    async fn start(identity: &'static str) -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let identity = Arc::new(Mutex::new(identity));
        let asked = Arc::new(Mutex::new(Vec::new()));
        let (shown, seen) = (identity.clone(), asked.clone());
        tokio::spawn(async move {
            loop {
                let (stream, _) = listener.accept().await.unwrap();
                let (shown, seen) = (shown.clone(), seen.clone());
                let service = hyper::service::service_fn(
                    move |req: hyper::Request<hyper::body::Incoming>| {
                        let path = req.uri().path().to_owned();
                        let identity = *shown.lock().unwrap();
                        seen.lock().unwrap().push(path.clone());
                        async move {
                            let server = json!({ "name": "box", "version": "1.2.3", "chatCount": "3", "identity": identity });
                            let answer = json!({ "server": server }).to_string();
                            let mut answer = Response::new(Full::new(Bytes::from(answer)));
                            if identity == "down" {
                                *answer.status_mut() = StatusCode::BAD_GATEWAY;
                            }
                            Ok::<_, Infallible>(answer)
                        }
                    },
                );
                tokio::spawn(async move {
                    // One request a connection, so a change shows at once.
                    let _ = hyper::server::conn::http1::Builder::new()
                        .keep_alive(false)
                        .serve_connection(TokioIo::new(stream), service)
                        .await;
                });
            }
        });
        Self { port, identity, asked }
    }
}

struct Setup {
    dir: tempfile::TempDir,
    servers: RemoteServers,
    front: Front,
}

impl Setup {
    /// A front whose `ssh` and `devtunnel` run these shell scripts.
    async fn new(ssh: &str, devtunnel: &str) -> Self {
        let dir = tempfile::tempdir().unwrap();
        let program = |name: &str, body: &str| {
            let file = dir.path().join(name);
            let text = format!("#!/bin/sh\ncd '{}'\n{body}\n", dir.path().display());
            std::fs::write(&file, text).unwrap();
            std::fs::set_permissions(&file, PermissionsExt::from_mode(0o755)).unwrap();
            file.to_str().unwrap().to_owned()
        };
        let options = Options {
            ssh: program("ssh", ssh),
            devtunnel: program("devtunnel", devtunnel),
            poll: Duration::from_millis(20),
            adopted_check: Duration::from_millis(50),
            ..Options::default()
        };
        let chats = ChatDatabase::default();
        chats.open(dir.path().to_str().unwrap()).unwrap();
        let servers = RemoteServers::new(chats, options);
        let front = Front::with_remote_servers(servers.clone()).await;
        assert_eq!(
            front.store("remote_servers/open", json!({})).await["result"]["value"],
            json!([])
        );
        Self { dir, servers, front }
    }

    async fn rpc(&self, method: &str, body: Value) -> Value {
        self.front.rpc(&format!("ServerService/{method}"), body).await
    }

    async fn add(&self, kind: &str, address: &str, port: u16) -> Value {
        let kind = format!("REMOTE_SERVER_KIND_{kind}");
        let body = json!({ "kind": kind, "label": "Box", "address": address, "localPort": port });
        self.rpc("CreateRemoteServer", body).await["server"].clone()
    }

    async fn listed(&self) -> Value {
        self.rpc("ListRemoteServers", json!({})).await["servers"][0].clone()
    }

    /// Waits until the only server shows `value`.
    async fn shows(&self, key: &str, value: &str) -> Value {
        for _ in 0..500 {
            let server = self.listed().await;
            if server[key] == value {
                return server;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        panic!("{key} never was {value}: {}", self.listed().await);
    }

    fn file(&self, name: &str) -> String {
        std::fs::read_to_string(self.dir.path().join(name)).unwrap_or_default()
    }

    /// The events with an action Node got since the last call.
    fn announced(&self) -> Vec<String> {
        let changed = self.front.node_got().into_iter();
        let changed = changed.filter(|(path, _)| path.ends_with("/event/remote-servers-changed"));
        changed
            .map(|(_, body)| {
                let body: Value = serde_json::from_str(&body).unwrap();
                let servers = body["servers"].as_str().unwrap();
                let servers: Vec<Value> = serde_json::from_str(servers).unwrap();
                format!("{} {}", body["action"].as_str().unwrap(), servers.len())
            })
            .collect()
    }
}

impl Drop for Setup {
    fn drop(&mut self) {
        self.servers.stop();
    }
}

fn alive(pid: &str) -> bool {
    Path::new(&format!("/proc/{}", pid.trim())).exists()
        || std::process::Command::new("kill").args(["-0", pid.trim()]).status().unwrap().success()
}

/// An `ssh` that signs in and forwards the port in `$port`.
const SSH: &str = r#"
echo "$@" >> args
echo $$ > pid
echo "debug1: Local forwarding listening on 127.0.0.1 port $(cat port)." >&2
echo "debug1: Entering interactive session." >&2
exec sleep 600"#;

#[tokio::test(flavor = "multi_thread")]
async fn keeps_url_servers_and_tells_node_first() {
    let setup = Setup::new("", "").await;
    let remote = Remote::start("box-1").await;
    let url = format!("http://127.0.0.1:{}", remote.port);
    let invalid = json!({ "kind": "REMOTE_SERVER_KIND_URL", "label": "Box", "address": "nope" });
    assert_eq!(setup.rpc("CreateRemoteServer", invalid).await["code"], "invalid_argument");

    let added = setup.add("URL", &format!("{url}/"), 0).await;
    assert_eq!(setup.announced(), ["added 1"]);
    assert_eq!(added["address"], url);
    assert_eq!(added["status"], "REMOTE_SERVER_STATUS_ONLINE");
    assert_eq!(added["serverIdentity"], "box-1");
    let id = added["id"].as_str().unwrap();
    let got = setup.rpc("GetRemoteServer", json!({ "id": id })).await;
    assert_eq!(got["health"]["version"], "1.2.3");
    assert_eq!(got["health"]["processCount"], 3);

    let renamed = json!({ "server": { "id": id, "label": "New" }, "updateMask": "label" });
    let renamed = setup.rpc("UpdateRemoteServer", renamed).await;
    assert_eq!(renamed["server"]["label"], "New");
    assert_eq!(renamed["server"]["address"], url);

    let run =
        |action: &str| json!({ "id": id, "action": format!("REMOTE_SERVER_ACTION_{action}") });
    let restarted = setup.rpc("RunRemoteServer", run("RESTART")).await;
    assert_eq!(restarted["message"], "Server is restarting...");
    let asked = remote.asked.lock().unwrap().last().cloned();
    assert_eq!(asked.as_deref(), Some("/rpc/coc.v1.ServerService/RestartServer"));
    let refused = setup.rpc("RunRemoteServer", run("RECONNECT")).await;
    assert_eq!(refused["message"], "Direct URL servers do not support reconnect");

    *remote.identity.lock().unwrap() = "down";
    let got = setup.rpc("GetRemoteServer", json!({ "id": id })).await;
    assert_eq!(got["health"]["error"], "HTTP 502");
    assert_eq!(setup.rpc("RunRemoteServer", run("RESTART")).await["code"], "unavailable");
    assert_eq!(setup.announced(), ["updated 1", "connection 1"]);

    assert_eq!(setup.rpc("DeleteRemoteServer", json!({ "id": id })).await, json!({}));
    assert_eq!(setup.announced(), ["removed 0"]);
    let gone = setup.rpc("DeleteRemoteServer", json!({ "id": id })).await;
    assert_eq!(gone["message"], format!("server {id} not found"));
}

#[tokio::test(flavor = "multi_thread")]
async fn an_unsaved_server_is_checked_and_not_kept() {
    let setup = Setup::new("", "").await;
    let test = json!({
        "kind": "REMOTE_SERVER_KIND_URL",
        "address": "http://127.0.0.1:1",
        "validateOnly": true
    });
    let health = setup.rpc("CreateRemoteServer", test).await["health"].clone();
    let error = health["error"].as_str().unwrap();
    assert!(error.starts_with("fetch failed: "), "{error}");
    assert_eq!(setup.listed().await, Value::Null);
}

#[tokio::test(flavor = "multi_thread")]
async fn an_ssh_server_is_connected_restarted_and_ended() {
    let remote = Remote::start("box-1").await;
    let setup = Setup::new(SSH, "").await;
    std::fs::write(setup.dir.path().join("port"), remote.port.to_string()).unwrap();
    let added = setup.add("SSH", "box", remote.port).await;
    assert_eq!(added["status"], "REMOTE_SERVER_STATUS_ONLINE", "{added}");
    assert!(setup.file("args").starts_with("-v -N "), "{}", setup.file("args"));
    let first = setup.file("pid");
    assert!(alive(&first));
    // The identity seen through our own forward is saved with the record.
    let list = setup.front.store("remote_servers/list", json!({})).await;
    assert_eq!(list["result"]["value"][0]["expectedIdentity"], "box-1");

    let id = added["id"].as_str().unwrap();
    let run = json!({ "id": id, "action": "REMOTE_SERVER_ACTION_RECONNECT" });
    let again = setup.rpc("RunRemoteServer", run).await;
    assert_eq!(again["server"]["status"], "REMOTE_SERVER_STATUS_ONLINE");
    let second = setup.file("pid");
    assert_ne!(first, second);

    // A connection that breaks is opened again by itself.
    std::process::Command::new("kill").arg(second.trim()).status().unwrap();
    for _ in 0..500 {
        if setup.file("pid") != second {
            break;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    setup.shows("status", "REMOTE_SERVER_STATUS_ONLINE").await;
    let third = setup.file("pid");
    assert_ne!(second, third);
    setup.servers.stop();
    assert!(!alive(&third));
}

#[tokio::test(flavor = "multi_thread")]
async fn a_refused_sign_in_says_so_and_waits() {
    let ssh = "echo run >> runs; echo 'me@box: Permission denied (publickey).' >&2; exit 255";
    let setup = Setup::new(ssh, "").await;
    let added = setup.add("SSH", "box", 1).await;
    assert_eq!(added["status"], "REMOTE_SERVER_STATUS_FAILED", "{added}");
    assert!(added["lastError"].as_str().unwrap().contains("Permission denied"), "{added}");
    assert_eq!(setup.file("runs"), "run\n");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_tunnel_that_was_there_is_used_while_it_reaches_the_same_server() {
    let remote = Remote::start("box-1").await;
    // Forwards at first; later its port is taken.
    let ssh = format!(
        "if [ -f taken ]; then echo 'bind [127.0.0.1]: Address already in use' >&2; exit 255; fi\n{SSH}"
    );
    let setup = Setup::new(&ssh, "").await;
    std::fs::write(setup.dir.path().join("port"), remote.port.to_string()).unwrap();
    let id = setup.add("SSH", "box", remote.port).await["id"].as_str().unwrap().to_owned();
    std::fs::write(setup.dir.path().join("taken"), "").unwrap();
    let run = json!({ "id": id, "action": "REMOTE_SERVER_ACTION_RECONNECT" });
    let adopted = setup.rpc("RunRemoteServer", run).await["server"].clone();
    assert_eq!(adopted["status"], "REMOTE_SERVER_STATUS_ONLINE", "{adopted}");
    assert_eq!(adopted["lastError"], "Using an existing SSH tunnel.");

    // Another server answers there now.
    *remote.identity.lock().unwrap() = "box-2";
    let error = format!(
        "Local port {} is in use and the server identity does not match. Free the port or choose another local port.",
        remote.port
    );
    setup.shows("lastError", &error).await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_dev_tunnel_is_connected_on_the_port_it_names() {
    let remote = Remote::start("box-1").await;
    let devtunnel = r#"
if [ "$1" = port ]; then
  echo "Found 1 tunnel port."
  echo "Port Number  Protocol  Current Connections"
  echo "4000         http      0"
  exit 0
fi
echo $$ > pid
echo "Forwarding from 127.0.0.1:$(cat port) to host port 4000."
exec sleep 600"#;
    let setup = Setup::new("", devtunnel).await;
    std::fs::write(setup.dir.path().join("port"), remote.port.to_string()).unwrap();
    let added = setup.add("DEV_TUNNEL", "box-coc", 0).await;
    assert_eq!(added["status"], "REMOTE_SERVER_STATUS_ONLINE", "{added}");
    assert_eq!(added["localPort"], remote.port);
    let pid = setup.file("pid");
    assert!(alive(&pid));

    let id = &added["id"];
    setup.rpc("DeleteRemoteServer", json!({ "id": id })).await;
    for _ in 0..200 {
        if !alive(&pid) {
            return;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    panic!("the tunnel is still there");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_dev_tunnel_whose_remote_restarts_is_connected_again_by_itself() {
    let remote = Remote::start("box-1").await;
    // `connect` ends when the remote goes away (`down`), and fails while it is away.
    let devtunnel = r#"
if [ -f down ]; then echo "no hosts are accepting connections" >&2; exit 1; fi
if [ "$1" = port ]; then echo "4000 http coc"; exit 0; fi
echo $$ > pid
echo "Forwarding from 127.0.0.1:$(cat port) to host port 4000."
while [ ! -f down ]; do sleep 0.05; done
exit 1"#;
    let setup = Setup::new("", devtunnel).await;
    std::fs::write(setup.dir.path().join("port"), remote.port.to_string()).unwrap();
    let added = setup.add("DEV_TUNNEL", "box-coc", 0).await;
    assert_eq!(added["status"], "REMOTE_SERVER_STATUS_ONLINE", "{added}");
    let first = setup.file("pid");

    std::fs::write(setup.dir.path().join("down"), "").unwrap();
    let failed = setup.shows("status", "REMOTE_SERVER_STATUS_FAILED").await;
    assert!(failed["lastError"].as_str().unwrap().contains("devtunnel connect exited"), "{failed}");
    // Retried after 2 s while it is still away, then 4 s later once it is back.
    tokio::time::sleep(Duration::from_millis(2_500)).await;
    let retried = setup.listed().await;
    assert_eq!(retried["status"], "REMOTE_SERVER_STATUS_FAILED", "{retried}");
    assert!(retried["lastError"].as_str().unwrap().contains("no hosts"), "{retried}");
    std::fs::remove_file(setup.dir.path().join("down")).unwrap();
    setup.shows("status", "REMOTE_SERVER_STATUS_ONLINE").await;
    assert_ne!(setup.file("pid"), first, "a new `devtunnel connect`");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_tunnel_that_cannot_be_listed_fails_with_its_reason() {
    let setup = Setup::new("", "echo 'Tunnel not found: box-coc' >&2; exit 1").await;
    let added = setup.add("DEV_TUNNEL", "box-coc", 0).await;
    assert_eq!(added["status"], "REMOTE_SERVER_STATUS_FAILED", "{added}");
    assert!(added["lastError"].as_str().unwrap().contains("box-coc"), "{added}");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_server_that_goes_down_is_still_known_by_its_identity_also_after_a_restart() {
    let setup = Setup::new("", "").await;
    let remote = Remote::start("box-1").await;
    let added = setup.add("URL", &format!("http://127.0.0.1:{}", remote.port), 0).await;
    assert_eq!(added["serverIdentity"], "box-1");
    let id = added["id"].as_str().unwrap().to_owned();

    *remote.identity.lock().unwrap() = "down";
    let got = setup.rpc("GetRemoteServer", json!({ "id": id })).await;
    assert_eq!(got["health"]["error"], "HTTP 502");
    let down = setup.shows("status", "REMOTE_SERVER_STATUS_OFFLINE").await;
    assert_eq!(down["serverIdentity"], "box-1");

    // A restart here while it is still down: the saved identity is used.
    let chats = ChatDatabase::default();
    chats.open(setup.dir.path().to_str().unwrap()).unwrap();
    let restarted = RemoteServers::new(chats, Options::default());
    let front = Front::with_remote_servers(restarted).await;
    let opened = front.store("remote_servers/open", json!({})).await;
    assert_eq!(opened["result"]["value"][0]["serverIdentity"], "box-1");

    // A different server at the address replaces it.
    *remote.identity.lock().unwrap() = "box-2";
    let got = front.rpc("ServerService/GetRemoteServer", json!({ "id": id })).await;
    assert_eq!(got["health"]["serverIdentity"], "box-2");
    let listed = front.rpc("ServerService/ListRemoteServers", json!({})).await;
    assert_eq!(listed["servers"][0]["serverIdentity"], "box-2");
}

/// A CoC that answers `GetServer` and the two Git calls of a transfer with
/// `diff` and `run` (none = a Connect `not_found`), and keeps what it was sent.
struct GitCoc {
    url: String,
    sent: Arc<Mutex<Vec<(String, Value)>>>,
}

impl GitCoc {
    async fn start(identity: &'static str, diff: Option<Value>, run: Option<Value>) -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        let sent = Arc::new(Mutex::new(Vec::new()));
        let seen = sent.clone();
        tokio::spawn(async move {
            loop {
                let (stream, _) = listener.accept().await.unwrap();
                let (seen, diff, run) = (seen.clone(), diff.clone(), run.clone());
                let service = hyper::service::service_fn(
                    move |req: hyper::Request<hyper::body::Incoming>| {
                        let (seen, diff, run) = (seen.clone(), diff.clone(), run.clone());
                        async move {
                            use http_body_util::BodyExt;
                            let path = req.uri().path().to_owned();
                            let body = req.into_body().collect().await.unwrap().to_bytes();
                            let body: Value = serde_json::from_slice(&body).unwrap_or_default();
                            let answer = match path.rsplit('/').next().unwrap() {
                                "GetServer" => Some(json!({ "server": { "identity": identity } })),
                                "Diff" => diff,
                                "Run" => run,
                                _ => None,
                            };
                            if !path.ends_with("GetServer") {
                                seen.lock().unwrap().push((path, body));
                            }
                            let mut answer = match answer {
                                Some(answer) => {
                                    Response::new(Full::new(Bytes::from(answer.to_string())))
                                }
                                None => {
                                    let error = json!({ "code": "not_found", "message": "Repo not found: source-ws" });
                                    let mut answer =
                                        Response::new(Full::new(Bytes::from(error.to_string())));
                                    *answer.status_mut() = StatusCode::NOT_FOUND;
                                    answer
                                }
                            };
                            answer
                                .headers_mut()
                                .insert("content-type", "application/json".parse().unwrap());
                            Ok::<_, Infallible>(answer)
                        }
                    },
                );
                tokio::spawn(async move {
                    let _ = hyper::server::conn::http1::Builder::new()
                        .serve_connection(TokioIo::new(stream), service)
                        .await;
                });
            }
        });
        Self { url, sent }
    }

    fn sent(&self) -> Vec<(String, Value)> {
        self.sent.lock().unwrap().clone()
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn moves_commits_from_one_remote_server_to_another() {
    let full = "cba987654321cba987654321cba987654321cba9";
    let exported = json!({
        "diff": "From abc123def456 Mon Sep 17 00:00:00 2001\n",
        "patchSource": {
            "repoId": "source-ws", "repoName": "Source Repo",
            "normalizedRemoteUrl": "example.test/org/repo", "repoSlug": "org/repo",
            "commits": [{ "sha": "abc123def456", "subject": "Move feature" }, { "sha": full, "subject": "Second move" }],
        },
    });
    let applied = json!({ "success": true, "sha": "def456abc789", "targetBranch": "main", "appliedCount": 2 });
    let source = GitCoc::start("source-coc", Some(exported), None).await;
    let target = GitCoc::start("target-coc", None, Some(applied)).await;
    let setup = Setup::new("", "").await;
    let add = |label: &str, url: &str| json!({ "kind": "REMOTE_SERVER_KIND_URL", "label": label, "address": url });
    let from = setup.rpc("CreateRemoteServer", add("Source Server", &source.url)).await;
    let to = setup.rpc("CreateRemoteServer", add("Target Server", &target.url)).await;
    let (from, to) = (from["server"]["id"].as_str().unwrap(), to["server"]["id"].as_str().unwrap());

    let request = json!({
        "sourceServerId": from, "sourceRepoId": "source-ws", "shas": [" abc123def456 ", full],
        "targetServerId": to, "targetRepoId": "target-ws", "stash": true,
    });
    let moved = setup.rpc("TransferCommits", request.clone()).await;
    assert_eq!(moved["result"]["sha"], "def456abc789");
    assert_eq!(moved["result"]["appliedCount"], 2);
    assert_eq!(moved["source"]["serverId"], from);
    assert_eq!(moved["source"]["serverLabel"], "Source Server");
    assert_eq!(moved["source"]["commits"][1]["sha"], full);
    assert_eq!(moved["targetServerLabel"], "Target Server");
    let shas = json!({ "shas": ["abc123def456", full] });
    assert_eq!(
        source.sent(),
        [(
            "/rpc/coc.v1.GitService/Diff".to_owned(),
            json!({ "repoId": "source-ws", "formatPatch": shas })
        )]
    );
    let sent = target.sent();
    assert_eq!(sent.len(), 1);
    assert_eq!(sent[0].0, "/rpc/coc.v1.GitService/Run");
    let apply = &sent[0].1["applyPatch"];
    assert_eq!(sent[0].1["repoId"], "target-ws");
    assert_eq!(apply["stash"], true);
    assert_eq!(apply["patch"], "From abc123def456 Mon Sep 17 00:00:00 2001\n");
    assert_eq!(apply["source"]["serverLabel"], "Source Server");
    assert_eq!(apply["source"]["normalizedRemoteUrl"], "example.test/org/repo");

    // A failed export names the server and phase, keeps the code, and never
    // reaches the target.
    let mut swapped = request.clone();
    swapped["sourceServerId"] = json!(to);
    swapped["targetServerId"] = json!(from);
    let failed = setup.rpc("TransferCommits", swapped).await;
    assert_eq!(failed["code"], "not_found");
    let said =
        format!("Cherry-pick export failed on Target Server ({to}): Repo not found: source-ws");
    assert_eq!(failed["message"], said);
    assert_eq!(source.sent().len(), 1);

    let refused = |body: Value| async { setup.rpc("TransferCommits", body).await };
    let base = json!({ "sourceRepoId": "s", "targetRepoId": "t" });
    let with = |extra: Value| {
        let mut body = base.clone();
        body.as_object_mut().unwrap().extend(extra.as_object().unwrap().clone());
        body
    };
    let bad = refused(with(json!({ "shas": ["not-a-hash!"] }))).await;
    assert_eq!(bad["message"], "shas must all be git commit hashes");
    let none = refused(with(json!({ "shas": [" "] }))).await;
    assert_eq!(none["message"], "at least one sha is required");
    let gone = refused(with(json!({ "shas": ["abc1234"], "sourceServerId": "gone" }))).await;
    assert_eq!(
        (gone["code"].as_str(), gone["message"].as_str()),
        (Some("not_found"), Some("Remote server not found: gone"))
    );
    // This test's front has no public address of its own.
    let here = refused(with(json!({ "shas": ["abc1234"] }))).await;
    assert_eq!(here["code"], "unavailable");
    let no_repo = refused(json!({ "sourceRepoId": "s", "shas": ["abc1234"] })).await;
    assert_eq!(no_repo["message"], "target_repo_id is required");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_transfer_from_a_server_that_is_down_says_so() {
    let setup = Setup::new("", "").await;
    let remote = Remote::start("box-1").await;
    let added = setup.add("URL", &format!("http://127.0.0.1:{}", remote.port), 0).await;
    *remote.identity.lock().unwrap() = "down";
    let id = added["id"].as_str().unwrap();
    let body = json!({ "sourceServerId": id, "sourceRepoId": "s", "shas": ["abc1234"], "targetRepoId": "t" });
    let refused = setup.rpc("TransferCommits", body).await;
    assert_eq!(refused["code"], "unavailable");
    assert_eq!(refused["message"], "Remote server \"Box\" is not online: HTTP 502");
}
