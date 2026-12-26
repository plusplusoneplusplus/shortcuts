//! A front with a fake Node server behind it that records what it gets.

// Each test program compiles its own copy and may use only part of it.
#![allow(dead_code)]

pub mod graph;
pub mod microsoft;
pub mod phone;
pub mod queue;
pub mod remote;
#[allow(dead_code)]
pub mod teams;

use std::collections::HashMap;

use std::net::SocketAddr;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};

use bytes::Bytes;
use coc_base::service_owner::ServiceOwners;
use coc_server::account_chats::AccountChats;
use coc_server::accounts::{self, Providers};
use coc_server::agent_tools::AgentTools;
use coc_server::chat_database::ChatDatabase;
use coc_server::chat_delivery::ChatDelivery;
use coc_server::chat_skills::ChatSkills;
use coc_server::chat_timers::ChatTimers;
use coc_server::file_store::FileStore;
use coc_server::internal::{self, Secret};
use coc_server::language_servers::LanguageServers;
use coc_server::live_config::LiveConfig;
use coc_server::pairings::PhonePairings;
use coc_server::peer_links::PeerLinks;
use coc_server::pr_watches::PrWatches;
use coc_server::proxy::{self, Readiness};
use coc_server::remote_servers::RemoteServers;
use coc_server::rpc::Upstream;
use coc_server::sandboxes::Sandboxes;
use coc_server::schedule_runs::ScheduleRuns;
use coc_server::services::repo_status::RepoStatus;
use coc_server::services::sandbox_thread_asks::{Parts, ThreadStarts};
use coc_server::services::{self, Registry};
use coc_server::stores::Stores;
use coc_server::task_queues::TaskQueues;
use coc_server::teams_chats::TeamsChats;
use coc_server::teams_connection::TeamsConnection;
use coc_server::terminals::Terminals;
use coc_server::transforms::Transforms;
use coc_server::voice::Voice;
use coc_server::whatsapp_connection::WhatsAppConnection;
use http_body_util::{BodyExt, Full};
use hyper::body::Incoming;
use hyper::header::HeaderValue;
use hyper::{Request, Response};
use hyper_util::rt::TokioIo;
use serde_json::{json, Value};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::watch;

/// The (path, body) of each request the fake Node server got.
pub type Seen = Arc<Mutex<Vec<(String, String)>>>;

/// How the fake Node server answers one query or stream. A test passes the answers it
/// needs (`Front::start_answering`), so a new query's fake answer lives in the
/// test file, or a file of its own here, never in this one.
#[derive(Clone)]
pub enum NodeAnswer {
    /// `{"result": <value>}`, whatever the body.
    Result(Value),
    /// The whole answer, from the request's body.
    Reply(Arc<dyn Fn(&str) -> String + Send + Sync>),
}

impl NodeAnswer {
    /// An answer made from each request's body.
    pub fn reply(reply: impl Fn(&str) -> String + Send + Sync + 'static) -> Self {
        NodeAnswer::Reply(Arc::new(reply))
    }

    fn answer(&self, body: &str) -> String {
        match self {
            NodeAnswer::Result(result) => json!({ "result": result }).to_string(),
            NodeAnswer::Reply(reply) => reply(body),
        }
    }
}

impl From<Value> for NodeAnswer {
    fn from(result: Value) -> Self {
        NodeAnswer::Result(result)
    }
}

/// Node's answer to `copilot-transform`: the scripted Copilot CLI, which says
/// `reply` to any prompt.
pub fn copilot_saying(reply: &str) -> NodeAnswer {
    let cli = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../core/tests/fixtures/copilot/fake-cli.cjs");
    let launch = json!({ "command": "node", "args": [cli], "set": { "FAKE_COPILOT_SAYS": reply } });
    json!({ "transport": "sdk", "launch": launch }).into()
}

/// Node's answers by query or stream name, or by method (`ChatService/GetChat`); any other
/// query gets `"node"`.
pub type Answers = HashMap<&'static str, NodeAnswer>;

async fn fake_node(answers: Answers, down: Arc<AtomicBool>) -> (SocketAddr, Seen) {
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
            let down = Arc::clone(&down);
            tokio::spawn(async move {
                let service = hyper::service::service_fn(move |req: Request<Incoming>| {
                    let (record, answers) = (Arc::clone(&record), Arc::clone(&answers));
                    let down = Arc::clone(&down);
                    async move {
                        if down.load(Ordering::Relaxed) {
                            return Err("hangs up");
                        }
                        let path = req.uri().path().to_owned();
                        let body = req.into_body().collect().await.unwrap().to_bytes();
                        let body = String::from_utf8_lossy(&body).into_owned();
                        let name = path
                            .rsplit_once("/query/")
                            .or_else(|| path.rsplit_once("/stream/"))
                            .map(|(_, name)| name)
                            .or_else(|| path.strip_prefix("/rpc/coc.v1."));
                        let answer = match name.and_then(|name| answers.get(name)) {
                            Some(answer) => answer.answer(&body),
                            None if path.contains("/event/") => {
                                json!({ "result": null }).to_string()
                            }
                            None => "\"node\"".to_owned(),
                        };
                        record.lock().unwrap().push((path, body));
                        Ok(Response::new(Full::new(Bytes::from(answer))))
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

/// Only the fake Node server, with these `answers` to queries.
pub async fn node_answering(
    answers: impl IntoIterator<Item = (&'static str, NodeAnswer)>,
) -> (Upstream, Seen) {
    let (addr, seen) = fake_node(answers.into_iter().collect(), Arc::default()).await;
    (Upstream { addr, secret: HeaderValue::from_static("s") }, seen)
}

/// What sends the chats their messages.
pub fn delivery(chats: &ChatDatabase) -> ChatDelivery {
    ChatDelivery::new(chats.clone(), TaskQueues::new(chats.clone()))
}

/// `stores` with everything the chat apps need besides the chats; what a test
/// does not bring is off.
fn with_chat_apps(stores: Stores, chats: &ChatDatabase) -> Stores {
    let teams = || TeamsConnection::new(chats.clone(), None, Default::default());
    Stores {
        teams_chats: Some(stores.teams_chats.unwrap_or_default()),
        teams_connection: Some(stores.teams_connection.unwrap_or_else(teams)),
        account_chats: Some(stores.account_chats.unwrap_or_default()),
        whatsapp: Some(stores.whatsapp.unwrap_or_default()),
        ..stores
    }
}

/// `stores` with everything the automations need besides the files.
fn with_automation_parts(stores: Stores, chats: &ChatDatabase, schedules: &FileStore) -> Stores {
    let queue = stores.queue.unwrap_or_else(|| TaskQueues::new(chats.clone()));
    let runs = || ScheduleRuns::new(chats.clone(), schedules.clone(), queue.clone());
    let timers = || ChatTimers::new(chats.clone(), delivery(chats));
    let watches = || PrWatches::new(chats.clone(), delivery(chats));
    Stores {
        schedule_runs: Some(stores.schedule_runs.unwrap_or_else(runs)),
        chat_timers: Some(stores.chat_timers.unwrap_or_else(timers)),
        pr_watches: Some(stores.pr_watches.unwrap_or_else(watches)),
        transforms: Some(stores.transforms.unwrap_or_default()),
        queue: Some(queue),
        ..stores
    }
}

/// The parts that start the threads in `sandboxes`; no other server is known.
fn with_thread_starts(stores: Stores, chats: &ChatDatabase, sandboxes: &Sandboxes) -> Stores {
    let queue = stores.queue.unwrap_or_else(|| TaskQueues::new(chats.clone()));
    let servers = RemoteServers::new(chats.clone(), Default::default());
    let links = PeerLinks::default();
    links.open_at("here", None, None).unwrap();
    let starts = ThreadStarts::new(Parts {
        chats: chats.clone(),
        sandboxes: sandboxes.clone(),
        queues: queue.clone(),
        transforms: stores.transforms.clone(),
        servers: servers.clone(),
        links: links.clone(),
    });
    Stores {
        queue: Some(queue),
        remote_servers: Some(servers),
        peer_channel: Some(links),
        thread_starts: Some(starts),
        ..stores
    }
}

pub struct Front {
    public: SocketAddr,
    channel: SocketAddr,
    seen: Seen,
    node_down: Arc<AtomicBool>,
    /// The stand-in Node, as this front reaches it.
    pub node: Upstream,
}

impl Front {
    /// A front that owns the stores of files and the chat database and answers the service `env`
    /// names (`COMMENT_SERVICE`). Node answers every query `"node"`.
    pub async fn start(env: &str) -> Front {
        Self::start_answering(env, []).await
    }

    /// [`Self::start`] with Node's `answers` to queries.
    pub async fn start_answering(
        env: &str,
        answers: impl IntoIterator<Item = (&'static str, NodeAnswer)>,
    ) -> Front {
        Self::start_with(env, Stores::default(), answers.into_iter().collect(), None).await
    }

    /// The account methods with these `providers`, and Node's `answers` to queries.
    pub async fn with_accounts(
        providers: Providers,
        answers: HashMap<&'static str, Value>,
    ) -> Front {
        let answers = answers.into_iter().map(|(name, result)| (name, result.into())).collect();
        Self::start_with("SETTING_SERVICE", Stores::default(), answers, Some(providers)).await
    }

    /// The Teams chats.
    pub async fn with_teams(chats: &TeamsChats, accounts: AccountChats) -> Front {
        let stores = Stores {
            teams_chats: Some(chats.clone()),
            account_chats: Some(accounts),
            ..Stores::default()
        };
        Self::start_with("MESSAGING_SERVICE", stores, Answers::new(), None).await
    }

    /// The WhatsApp connection.
    pub async fn with_whatsapp(whatsapp: &WhatsAppConnection) -> Front {
        let stores = Stores { whatsapp: Some(whatsapp.clone()), ..Stores::default() };
        Self::start_with("MESSAGING_SERVICE", stores, Answers::new(), None).await
    }

    /// The phone pairing methods.
    pub async fn with_pairings(pairings: PhonePairings) -> Front {
        let stores = Stores { pairings: Some(pairings), ..Stores::default() };
        Self::start_with("SERVER_SERVICE", stores, Answers::new(), None).await
    }

    /// The voice methods, with Node's `context` and its AI model's `reply`.
    pub async fn with_voice(voice: Voice, context: Value, reply: &str) -> Front {
        let stores = Stores { voice: Some(voice), ..Stores::default() };
        let reply = json!({ "reply": reply });
        let answers =
            Answers::from([("voice-context", context.into()), ("dictation-ai", reply.into())]);
        Self::start_with("SERVER_SERVICE", stores, answers, None).await
    }

    /// The voice methods, with the AI model asked here on a CLI that says `reply`.
    pub async fn with_voice_and_cli(voice: Voice, context: Value, reply: &str) -> Front {
        let transforms = Some(Transforms::default());
        let stores = Stores { voice: Some(voice), transforms, ..Stores::default() };
        let answers =
            [("voice-context", context.into()), ("copilot-transform", copilot_saying(reply))];
        Self::start_with("SERVER_SERVICE", stores, answers.into(), None).await
    }

    /// The setting methods, with Node's `settings-context`.
    pub async fn with_settings(context: Value) -> Front {
        let live = LiveConfig::default();
        live.open(context["configPath"].as_str().unwrap(), None).unwrap();
        let stores = Stores { settings: Some(live), ..Stores::default() };
        let answers = Answers::from([("settings-context", context.into())]);
        Self::start_with("SETTING_SERVICE", stores, answers, None).await
    }

    /// The terminals, with Node's answer to `terminal-context`.
    pub async fn with_terminals(terminals: Terminals, context: Value) -> Front {
        let stores = Stores { terminals: Some(terminals), ..Stores::default() };
        let answers = Answers::from([("terminal-context", context.into())]);
        Self::start_with("SERVER_SERVICE", stores, answers, None).await
    }

    /// The language servers, with Node's answer to `language-server-context`.
    pub async fn with_language_servers(
        servers: LanguageServers,
        context: impl Fn(&str) -> String + Send + Sync + 'static,
    ) -> Front {
        let stores = Stores { language_servers: Some(servers), ..Stores::default() };
        let answers = Answers::from([("language-server-context", NodeAnswer::reply(context))]);
        Self::start_with("EXTENSION_SERVICE", stores, answers, None).await
    }

    /// What picks a chat's skills, with Node's answer to `skill-context`.
    pub async fn with_chat_skills(
        context: impl Fn(&str) -> String + Send + Sync + 'static,
    ) -> Front {
        let stores = Stores { chat_skills: Some(ChatSkills::default()), ..Stores::default() };
        let answers = Answers::from([("skill-context", NodeAnswer::reply(context))]);
        Self::start_with("EXTENSION_SERVICE", stores, answers, None).await
    }

    /// The remote servers, with every change going to Node.
    pub async fn with_remote_servers(servers: RemoteServers) -> Front {
        let stores = Stores { remote_servers: Some(servers), ..Stores::default() };
        Self::start_with("SERVER_SERVICE", stores, Answers::new(), None).await
    }

    /// The event channel to other servers, with Node's `answers` (its
    /// handlers answer `peer-event`).
    pub async fn with_peer_links(links: PeerLinks, answers: Answers) -> Front {
        let stores = Stores { peer_channel: Some(links), ..Stores::default() };
        Self::start_with("SERVER_SERVICE", stores, answers, None).await
    }

    /// The agents' tools, with Node's `answers`.
    pub async fn with_agent_tools(
        answers: impl IntoIterator<Item = (&'static str, NodeAnswer)>,
    ) -> Front {
        let chats = ChatDatabase::default();
        let transforms = Some(Transforms::default());
        let tools = AgentTools::new(
            chats.clone(),
            Default::default(),
            transforms,
            Default::default(),
            Default::default(),
        );
        let stores = Stores { chats: Some(chats), agent_tools: Some(tools), ..Stores::default() };
        Self::start_with("CHAT_SERVICE", stores, answers.into_iter().collect(), None).await
    }

    pub async fn start_with(
        env: &str,
        stores: Stores,
        answers: Answers,
        providers: Option<Providers>,
    ) -> Front {
        let vars = [(format!("COC_SERVICE_OWNER_{env}"), "server".to_owned())];
        let owners = ServiceOwners::from_vars(services::SERVED, vars).unwrap();
        let node_down = Arc::new(AtomicBool::new(false));
        let (node, seen) = fake_node(answers, Arc::clone(&node_down)).await;
        let node = Upstream { addr: node, secret: HeaderValue::from_static("s") };
        let reached = node.clone();
        let chats = stores.chats.clone().unwrap_or_default();
        let sandboxes = stores.sandboxes.clone();
        let sandboxes = sandboxes.unwrap_or_else(|| Sandboxes::new(chats.clone()));
        sandboxes.connect(node.clone());
        let git_status = stores.git_status.clone();
        let git_status = git_status.unwrap_or_else(|| RepoStatus::new(chats.clone()));
        let schedules = stores.schedules.clone().unwrap_or_else(FileStore::schedules);
        let stores = match env {
            "AUTOMATION_SERVICE" => with_automation_parts(stores, &chats, &schedules),
            "SANDBOX_SERVICE" if stores.thread_starts.is_none() => {
                with_thread_starts(stores, &chats, &sandboxes)
            }
            "EXTENSION_SERVICE" => Stores {
                mcp_sign_ins: Some(stores.mcp_sign_ins.unwrap_or_default()),
                agent_catalog: Some(stores.agent_catalog.unwrap_or_default()),
                ..stores
            },
            "SETTING_SERVICE" => {
                Stores { settings: Some(stores.settings.unwrap_or_default()), ..stores }
            }
            "CHAT_SERVICE" => Stores {
                queue: Some(stores.queue.unwrap_or_else(|| TaskQueues::new(chats.clone()))),
                ..stores
            },
            "MESSAGING_SERVICE" => with_chat_apps(stores, &chats),
            _ => stores,
        };
        let stores = Stores {
            sandboxes: Some(sandboxes),
            git_status: Some(git_status),
            comments: Some(FileStore::comments()),
            schedules: Some(schedules),
            accounts: Some(FileStore::accounts()),
            chats: Some(chats),
            ..stores
        };
        if let Some(terminals) = &stores.terminals {
            terminals.connect(&node);
        }
        if let Some(servers) = &stores.language_servers {
            servers.connect(&node);
        }
        if let Some(tools) = &stores.agent_tools {
            tools.connect(&node);
        }
        if let Some(status) = &stores.git_status {
            status.connect(&node);
        }
        if let Some(servers) = &stores.remote_servers {
            servers.connect(&node);
        }
        if let Some(links) = &stores.peer_channel {
            links.connect(&node);
            if let Some(starts) = &stores.thread_starts {
                links.start_threads(starts);
            }
            if let Some(moves) = &stores.thread_moves {
                links.move_threads(moves);
            }
        }
        if let Some(skills) = &stores.chat_skills {
            skills.connect(&node);
        }
        if let Some(delivery) = stores.chat_delivery.clone() {
            tokio::spawn(delivery.start(node.clone()));
        }
        if let Some(timers) = &stores.chat_timers {
            tokio::spawn(
                timers.clone().start(node.clone(), tokio_util::sync::CancellationToken::new()),
            );
        }
        if let Some(watches) = &stores.pr_watches {
            tokio::spawn(watches.clone().start(node.clone()));
        }
        if let Some(runs) = &stores.schedule_runs {
            tokio::spawn(runs.clone().start(node.clone()));
        }
        if let Some(starts) = &stores.thread_starts {
            starts.start(&node);
        }
        if let Some(plans) = stores.linked_plans.clone() {
            tokio::spawn(plans.start(node.clone()));
        }
        if let Some(moves) = stores.thread_moves.clone() {
            tokio::spawn(moves.start(node.clone()));
        }
        if let Some(results) = &stores.thread_results {
            results.start(node.clone());
        }
        if let Some(replies) = &stores.project_replies {
            tokio::spawn(replies.clone().start(node.clone()));
        }
        if let Some(messaging) = &stores.messaging {
            tokio::spawn(messaging.clone().start(node.clone()));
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
        if let Some(links) = &stores.peer_channel {
            links.answer_calls(&registry);
        }
        let local = Arc::new(OnceLock::from(registry));
        tokio::spawn(proxy::serve_with(listener, node.secret, ready, local));
        Front { public, channel, seen, node_down, node: reached }
    }

    pub async fn store(&self, op: &str, body: Value) -> Value {
        let path = format!("/__coc_internal/v1/store/{op}");
        serde_json::from_str(&post(self.channel, &path, body.to_string()).await).unwrap()
    }

    pub async fn rpc(&self, method: &str, body: Value) -> Value {
        let path = format!("/rpc/coc.v1.{method}");
        serde_json::from_str(&post(self.public, &path, body.to_string()).await).unwrap()
    }

    /// The address of a WebSocket on the public port, or on Node's channel.
    pub fn socket(&self, path: &str) -> String {
        format!("ws://{}{path}", self.public)
    }

    /// A `BatchReads` call with this body; the answer's envelopes as text.
    pub async fn batch(&self, body: Vec<u8>) -> String {
        let path = "/rpc/coc.v1.ServerService/BatchReads";
        send(self.public, path, "application/connect+json", body).await
    }

    /// The public port's URL.
    pub fn url(&self) -> String {
        format!("http://{}", self.public)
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

/// An `az` of this test process that knows one account, once it is signed in.
#[cfg(unix)]
pub struct AzureCli(tempfile::TempDir);

#[cfg(unix)]
impl AzureCli {
    /// Signed out. It changes this process's `PATH`.
    pub fn on_path() -> Self {
        let tools = tempfile::tempdir().unwrap();
        let (sub, tenant) =
            ("bbbbbbbb-0000-4000-8000-000000000001", "aaaaaaaa-0000-4000-8000-000000000001");
        let script = format!(
            r#"#!/bin/sh
token=$(cat "{}/token" 2>/dev/null) || {{ echo "Please run 'az login' to setup account." >&2; exit 1; }}
if [ "$2" = show ]; then
  echo '{{"id":"{sub}","tenantId":"{tenant}","user":{{"name":"active","type":"user"}}}}'
else
  echo '{{"accessToken":"'"$token"'","tokenType":"Bearer","tenant":"{tenant}","subscription":"{sub}","expires_on":4102444800}}'
fi
"#,
            tools.path().display()
        );
        coc_base::programs::write_program(&tools.path().join("az"), script).unwrap();
        let path = std::env::var("PATH").unwrap_or_default();
        std::env::set_var("PATH", format!("{}:{path}", tools.path().display()));
        Self(tools)
    }

    pub fn sign_in(&self, token: &str) {
        std::fs::write(self.0.path().join("token"), token).unwrap();
    }
}
