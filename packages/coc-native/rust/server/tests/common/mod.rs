//! A front with a fake Node server behind it that records what it gets.

// Each test file compiles its own copy and uses part of it.
#![allow(dead_code)]

use std::collections::HashMap;
use std::convert::Infallible;
use std::net::SocketAddr;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};

use base64::prelude::{Engine, BASE64_STANDARD};
use bytes::Bytes;
use coc_api::v1::{BackgroundCommand, Chat, ListChatsResponse};
use coc_api::Message;
use coc_base::service_owner::ServiceOwners;
use coc_server::accounts::{self, Providers};
use coc_server::chat_database::ChatDatabase;
use coc_server::file_store::FileStore;
use coc_server::internal::{self, Secret};
use coc_server::pairings::PhonePairings;
use coc_server::proxy::{self, Readiness};
use coc_server::rpc::Upstream;
use coc_server::services::{self, Registry};
use coc_server::stores::Stores;
use coc_server::teams_chats::TeamsChats;
use http_body_util::{BodyExt, Full};
use hyper::body::Incoming;
use hyper::header::HeaderValue;
use hyper::{Request, Response};
use hyper_util::rt::TokioIo;
use serde_json::{json, Value};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::watch;

/// Node's part of the asked chats: `busy` runs a command, the reply of `live`
/// is streaming.
fn chat_context(body: &str) -> String {
    let body: Value = serde_json::from_str(body).unwrap();
    let ids = body["chats"].as_array().unwrap().iter().map(|chat| chat["id"].as_str().unwrap());
    if body["parts"] == "whole" && ids.clone().any(|id| id == "live") {
        return serde_json::json!({ "result": { "live": true } }).to_string();
    }
    let command = || BackgroundCommand { id: "b".into(), ..Default::default() };
    let chat = |id: &str| Chat {
        id: id.to_owned(),
        folder_id: "folder".to_owned(),
        background_commands: (id == "busy").then(command).into_iter().collect(),
        ..Default::default()
    };
    let chats = ListChatsResponse { chats: ids.map(chat).collect(), ..Default::default() };
    let chats = BASE64_STANDARD.encode(chats.encode_to_vec());
    serde_json::json!({ "result": { "chats": chats, "running": ["busy"] } }).to_string()
}

/// Node's `sandbox-context` answer: no sandbox host when `no-host` is asked
/// for, a broken answer for `broken`, else the label of `srv-a` and the disk
/// scan of sandbox `sb2`.
fn sandbox_context(body: &str) -> String {
    let body: Value = serde_json::from_str(body).unwrap();
    let asked = |name: &str| body["servers"].as_array().unwrap().iter().any(|s| s == name);
    if asked("broken") {
        return r#"{"result":{"host":"yes"}}"#.to_owned();
    }
    if asked("no-host") {
        return r#"{"result":{"host":false}}"#.to_owned();
    }
    let labels = if asked("srv-a") { r#"{"srv-a":"Laptop"}"# } else { "{}" };
    let measured = r#"{"sb2":{"measuredAt":"2026-01-01T00:00:09.000Z","sizeBytes":4096}}"#;
    format!(r#"{{"result":{{"host":true,"serverLabels":{labels},"measurements":{measured}}}}}"#)
}

/// The (path, body) of each request the fake Node server got.
type Seen = Arc<Mutex<Vec<(String, String)>>>;

/// The repo `github` or `ado`; no other id is registered.
fn pull_request_scope(body: &str, data_dir: &str) -> Value {
    let id = serde_json::from_str::<Value>(body).unwrap()["repoId"].as_str().unwrap().to_owned();
    let remote = match id.as_str() {
        "github" => "https://github.com/acme/app.git",
        "ado" => "https://dev.azure.com/acme/web/_git/app",
        // A query that fails.
        "broken" => return serde_json::json!({ "error": { "code": "internal" } }),
        _ => return serde_json::json!({ "result": null }),
    };
    serde_json::json!({ "result": {
        "dataDir": data_dir,
        "tokenStore": {
            "namespace": "test", "file": format!("{data_dir}/tokens.json"),
            "coordinationDirectory": data_dir, "osStore": false,
        },
        "context": { "remoteUrl": remote, "repoId": id },
        "localPath": "", "storageOriginId": id,
    } })
}

async fn fake_node(
    answers: HashMap<&'static str, Value>,
    down: Arc<AtomicBool>,
) -> (SocketAddr, Seen) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let seen = Seen::default();
    let record = Arc::clone(&seen);
    let answers = Arc::new(answers);
    tokio::spawn(async move {
        loop {
            let (stream, _) = listener.accept().await.unwrap();
            if down.load(Ordering::Relaxed) {
                continue;
            }
            let (record, answers) = (Arc::clone(&record), Arc::clone(&answers));
            tokio::spawn(async move {
                let service = hyper::service::service_fn(move |req: Request<Incoming>| {
                    let (record, answers) = (Arc::clone(&record), Arc::clone(&answers));
                    async move {
                        let path = req.uri().path().to_owned();
                        let body = req.into_body().collect().await.unwrap().to_bytes();
                        let body = String::from_utf8_lossy(&body).into_owned();
                        let name = path.rsplit_once("/query/").map(|(_, name)| name);
                        let answer = match name.and_then(|name| answers.get(name)) {
                            Some(result) => json!({ "result": result }).to_string(),
                            None if name == Some("chat-context") => chat_context(&body),
                            None if path.contains("/event/") => {
                                json!({ "result": null }).to_string()
                            }
                            None if name == Some("sandbox-context") => sandbox_context(&body),
                            None if name == Some("pull-request-scope") => {
                                let data_dir = answers["data-dir"]["dataDir"].as_str().unwrap();
                                pull_request_scope(&body, data_dir).to_string()
                            }
                            None => "\"node\"".to_owned(),
                        };
                        record.lock().unwrap().push((path, body));
                        Ok::<_, Infallible>(Response::new(Full::new(Bytes::from(answer))))
                    }
                });
                let _ = hyper::server::conn::http1::Builder::new()
                    .serve_connection(TokioIo::new(stream), service)
                    .await;
            });
        }
    });
    (addr, seen)
}

pub struct Front {
    public: SocketAddr,
    channel: SocketAddr,
    seen: Seen,
    node_down: Arc<AtomicBool>,
}

impl Front {
    /// A front that owns the stores of files and the chat database and answers the service `env`
    /// names (`COMMENT_SERVICE`).
    pub async fn start(env: &str) -> Front {
        Self::start_on(env, "").await
    }

    /// [`Self::start`] with a Node server that uses `data_dir`.
    pub async fn start_on(env: &str, data_dir: &str) -> Front {
        let schedules = json!({
            "timeZone": "UTC", "workspaces": [{ "id": "ws", "running": [], "lastRuns": {} }],
        });
        let data_dir = json!({ "dataDir": data_dir });
        let answers = HashMap::from([("schedule-context", schedules), ("data-dir", data_dir)]);
        Self::start_with(env, Stores::default(), answers, None).await
    }

    /// The account methods with these `providers`, and Node's `answers` to queries.
    pub async fn with_accounts(
        providers: Providers,
        answers: HashMap<&'static str, Value>,
    ) -> Front {
        Self::start_with("SETTING_SERVICE", Stores::default(), answers, Some(providers)).await
    }

    /// The Teams chats, answered here and on Node's calls, with their live
    /// events going to Node.
    pub async fn with_teams(chats: &TeamsChats) -> Front {
        let stores = Stores { teams_chats: Some(chats.clone()), ..Stores::default() };
        Self::start_with("MESSAGING_SERVICE", stores, HashMap::new(), None).await
    }

    /// The phone pairing methods, with Node's answer to `pairing-door`.
    pub async fn with_pairings(pairings: PhonePairings, door: Value) -> Front {
        let stores = Stores { pairings: Some(pairings), ..Stores::default() };
        let answers = HashMap::from([("pairing-door", door)]);
        Self::start_with("SERVER_SERVICE", stores, answers, None).await
    }

    async fn start_with(
        env: &str,
        stores: Stores,
        answers: HashMap<&'static str, Value>,
        providers: Option<Providers>,
    ) -> Front {
        let vars = [(format!("COC_SERVICE_OWNER_{env}"), "server".to_owned())];
        let owners = ServiceOwners::from_vars(services::SERVED, vars).unwrap();
        let node_down = Arc::new(AtomicBool::new(false));
        let (node, seen) = fake_node(answers, Arc::clone(&node_down)).await;
        let node = Upstream { addr: node, secret: HeaderValue::from_static("s") };
        let stores = Stores {
            comments: Some(FileStore::comments()),
            schedules: Some(FileStore::schedules()),
            accounts: Some(FileStore::accounts()),
            chats: Some(ChatDatabase::default()),
            ..stores
        };
        if let Some(chats) = &stores.teams_chats {
            tokio::spawn(chats.clone().relay(node.clone()));
        }
        let internal = internal::bind_loopback().await.unwrap();
        let channel = internal.local_addr().unwrap();
        let (listening, _) = watch::channel(None);
        tokio::spawn(internal::serve(internal, Secret::new("s"), stores.channel(), listening));
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let public = listener.local_addr().unwrap();
        let (tx, ready) = watch::channel(Readiness::Ready(node.addr));
        // Keep the sender alive with the proxy.
        std::mem::forget(tx);
        let mut registry = Registry::for_owners(&owners, &node, &stores);
        if let (Some(providers), Some(store)) = (providers, &stores.accounts) {
            accounts::register(&mut registry, &node, store, providers);
        }
        let local = Arc::new(OnceLock::from(registry));
        tokio::spawn(proxy::serve_with(listener, node.secret, ready, local));
        Front { public, channel, seen, node_down }
    }

    pub async fn store(&self, op: &str, body: Value) -> Value {
        let path = format!("/__coc_internal/v1/store/{op}");
        serde_json::from_str(&post(self.channel, &path, body.to_string()).await).unwrap()
    }

    pub async fn rpc(&self, method: &str, body: Value) -> Value {
        let path = format!("/rpc/coc.v1.{method}");
        serde_json::from_str(&post(self.public, &path, body.to_string()).await).unwrap()
    }

    /// A `BatchReads` call with this body; the answer's envelopes as text.
    pub async fn batch(&self, body: Vec<u8>) -> String {
        let path = "/rpc/coc.v1.ServerService/BatchReads";
        send(self.public, path, "application/connect+json", body).await
    }

    /// While `down`, Node hangs up on everyone.
    pub fn set_node_down(&self, down: bool) {
        self.node_down.store(down, Ordering::Relaxed);
    }

    /// What Node got since the last call.
    pub fn node_got(&self) -> Vec<(String, String)> {
        std::mem::take(&mut self.seen.lock().unwrap())
    }
}

async fn post(addr: SocketAddr, path: &str, body: String) -> String {
    send(addr, path, "application/json", body.into()).await
}

async fn send(addr: SocketAddr, path: &str, content_type: &str, body: Vec<u8>) -> String {
    let stream = TcpStream::connect(addr).await.unwrap();
    let (mut sender, conn) =
        hyper::client::conn::http1::handshake(TokioIo::new(stream)).await.unwrap();
    tokio::spawn(conn);
    let req = Request::post(path)
        .header("host", addr.to_string())
        .header("content-type", content_type)
        .header("x-coc-front", "s")
        .body(Full::new(Bytes::from(body)))
        .unwrap();
    let body = sender.send_request(req).await.unwrap().into_body().collect().await.unwrap();
    String::from_utf8_lossy(&body.to_bytes()).into_owned()
}
