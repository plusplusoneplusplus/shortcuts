//! The running language servers (`COC_STORE_OWNER_LANGUAGE_SERVERS=server`):
//! their processes, the editors attached to them and `/ws/language-server`.
//! All of it is `coc_native_core::language_servers::host`, which the addon
//! runs when Node owns them; this module gives it sockets and callers.
//!
//! `/ws/language-server` is answered here for the pages the registry would
//! answer (`Registry::socket`). Every other socket (a phone's, another
//! server's) first passes Node's checks, and Node then hands it on over the
//! internal channel's `language-server` route. Where a repo is and how many
//! servers may run come from Node each time (`language-server-context`).
//!
//! Node's side is coc's `server/language-servers/front-language-servers.ts`.

use std::collections::HashMap;
use std::future::Future;
use std::sync::{Arc, Mutex, MutexGuard, OnceLock, PoisonError, Weak};
use std::time::Duration;

use bytes::Bytes;
use coc_base::store_owner::StoreId;
use coc_native_core::language_servers::host::{
    HostCall, HostEvent, HostFacts, HostOptions, LanguageServerHost, SessionLimits,
};
use coc_native_core::language_servers::runtimes::BUNDLED_SPECIFIERS;
use futures_util::{SinkExt, StreamExt};
use serde::Deserialize;
use serde_json::{json, Value};
use tokio::sync::mpsc::{self, UnboundedSender};
use tokio::sync::oneshot;
use tokio_tungstenite::tungstenite::protocol::CloseFrame;
use tokio_tungstenite::tungstenite::Message;

use crate::internal::{self, ChannelError, ErrorCode};
use crate::rpc::{self, RpcError, Upstream};
use crate::services::Registry;
use crate::websocket::{self, Socket, SocketHandler, HEARTBEAT};

/// The path of an editor's live connection.
const SOCKET_PATH: &str = "/ws/language-server";
/// Node's `language-server-context` query.
const CONTEXT_QUERY: &str = "language-server-context";
/// How long the servers get to end when this process stops: longer than the
/// host waits before and after it kills one.
const STOP_TIMEOUT: Duration = Duration::from_secs(10);

/// Node's answer to `language-server-context`.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Context {
    pub data_dir: String,
    pub facts: HostFacts,
    /// The repo's folder; none for an unknown repo.
    root_path: Option<String>,
    max_sessions: f64,
    max_sessions_per_workspace: f64,
}

impl Context {
    fn limits(&self) -> SessionLimits {
        SessionLimits { total: self.max_sessions, per_workspace: self.max_sessions_per_workspace }
    }
}

type Reply = Result<String, String>;

#[derive(Default)]
struct State {
    clients: HashMap<String, UnboundedSender<Message>>,
    calls: HashMap<u32, oneshot::Sender<Reply>>,
    next_call: u32,
    stopped: bool,
}

#[derive(Default)]
struct Inner {
    node: OnceLock<Upstream>,
    /// Started with the first editor, by what Node then says of this machine.
    host: OnceLock<LanguageServerHost>,
    state: Mutex<State>,
}

impl Inner {
    fn state(&self) -> MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// On the host's own thread, in order.
    fn on_event(&self, event: HostEvent) {
        match event {
            HostEvent::Send { client, text } => {
                if let Some(client) = self.state().clients.get(&client) {
                    let _ = client.send(Message::text(text));
                }
            }
            HostEvent::Warn { message } => eprintln!("[coc-server] language servers: {message}"),
            HostEvent::Reply { call, result } => {
                if let Some(waiting) = self.state().calls.remove(&call) {
                    let _ = waiting.send(result);
                }
            }
        }
    }
}

/// The language servers of this process.
#[derive(Clone, Default)]
pub struct LanguageServers(Arc<Inner>);

impl LanguageServers {
    /// The Node server to ask about repos.
    pub fn connect(&self, node: &Upstream) {
        let _ = self.0.node.set(node.clone());
    }

    /// What Node says of this machine and the repo.
    pub async fn context(&self, repo: &str) -> Result<Context, RpcError> {
        let starting = || RpcError::Transport("the CoC server is still starting".into());
        let node = self.0.node.get().ok_or_else(starting)?;
        let body = json!({ "repoId": repo, "bundled": BUNDLED_SPECIFIERS });
        rpc::query_as(node, CONTEXT_QUERY, &body).await
    }

    fn host(&self, context: &Context) -> &LanguageServerHost {
        self.0.host.get_or_init(|| {
            let options = HostOptions {
                data_dir: context.data_dir.clone(),
                facts: context.facts.clone(),
                ..HostOptions::default()
            };
            let inner: Weak<Inner> = Arc::downgrade(&self.0);
            LanguageServerHost::start(options, move |event| {
                if let Some(inner) = inner.upgrade() {
                    inner.on_event(event);
                }
            })
        })
    }

    /// Tells the host at once, so calls keep their order; the future is its
    /// answer, `None` while no server has ever run.
    fn call(
        &self,
        op: HostCall,
    ) -> impl Future<Output = Result<Option<String>, String>> + Send + 'static {
        let reply = self.0.host.get().map(|host| {
            let (send, reply) = oneshot::channel();
            let call = {
                let mut state = self.0.state();
                state.next_call = state.next_call.wrapping_add(1);
                let call = state.next_call;
                state.calls.insert(call, send);
                call
            };
            host.call(call, op);
            reply
        });
        async move {
            let Some(reply) = reply else { return Ok(None) };
            reply.await.map_err(|_| "the language server host stopped".to_owned())?.map(Some)
        }
    }

    /// A repo's sessions, most recently used first.
    pub async fn states(&self, repo: &str) -> Result<Vec<Value>, String> {
        match self.call(HostCall::States(Some(repo.to_owned()))).await? {
            Some(states) => serde_json::from_str(&states).map_err(|error| error.to_string()),
            None => Ok(Vec::new()),
        }
    }

    /// Restarts a session and waits until it runs or fails; false when it is
    /// not the repo's.
    pub async fn retry(&self, repo: &str, session: &str) -> Result<bool, String> {
        let op = HostCall::Retry { workspace_id: repo.to_owned(), session_id: session.to_owned() };
        Ok(self.call(op).await?.as_deref() == Some("true"))
    }

    /// Replaces the sessions whose saved definition changed; answered once the
    /// old processes ended.
    pub fn config_changed(
        &self,
        repo: &str,
    ) -> impl Future<Output = Result<(), String>> + Send + 'static {
        let done = self.call(HostCall::ConfigChanged(repo.to_owned()));
        async move { done.await.map(drop) }
    }

    /// Ends a removed repo's language servers.
    async fn dispose_workspace(&self, repo: &str) -> Result<(), String> {
        self.call(HostCall::DisposeWorkspace(repo.to_owned())).await.map(drop)
    }

    /// Drops the editors, then ends every language server.
    pub async fn stop(&self) {
        {
            let mut state = self.0.state();
            state.stopped = true;
            for (_, client) in state.clients.drain() {
                let _ = client.send(close(1001, "Server shutting down"));
            }
        }
        if tokio::time::timeout(STOP_TIMEOUT, self.call(HostCall::Dispose)).await.is_err() {
            eprintln!("[coc-server] some language servers did not end in time");
        }
    }

    /// Answers WebSocket handshakes. The caller has checked who asks.
    fn sockets(&self) -> SocketHandler {
        let servers = self.clone();
        Arc::new(move |req| {
            let query = |name| websocket::query(req.uri(), name).unwrap_or_default();
            let (repo, editor) = (query("workspaceId"), query("editingSessionId"));
            let servers = servers.clone();
            websocket::open(req, move |socket| servers.serve(socket, repo, editor))
        })
    }

    async fn serve(self, mut socket: Socket, repo: String, editor: String) {
        let checked = if repo.is_empty() || editor.is_empty() {
            let message = "Missing workspaceId or editingSessionId parameter";
            Err((4001, message, "Missing parameters"))
        } else {
            match self.context(&repo).await {
                Ok(Context { root_path: None, .. }) => {
                    Err((4001, "Unknown workspace", "Unknown workspace"))
                }
                Ok(context) => Ok(context),
                Err(error) => {
                    eprintln!("[coc-server] asking Node about an editor's repo: {error}");
                    let message = "Failed to validate workspace";
                    Err((4002, message, message))
                }
            }
        };
        let context = match checked {
            Ok(context) => context,
            Err((code, message, reason)) => {
                let error = json!({ "type": "lsp-error", "message": message });
                let _ = socket.send(Message::text(error.to_string())).await;
                let _ = socket.send(close(code, reason)).await;
                return;
            }
        };
        let id = uuid::Uuid::new_v4().to_string();
        let (mut write, mut read) = socket.split();
        let (send, mut queued) = mpsc::unbounded_channel();
        let welcome = json!({
            "type": "lsp-welcome", "clientId": id, "workspaceId": repo, "editingSessionId": editor,
        });
        let _ = send.send(Message::text(welcome.to_string()));
        {
            let mut state = self.0.state();
            if state.stopped {
                return;
            }
            state.clients.insert(id.clone(), send.clone());
        }
        let root = context.root_path.clone().expect("checked above");
        let host = self.host(&context);
        host.client_open(id.clone(), repo.clone(), root, editor);

        // Its own task: an editor that reads slowly must not hold up its input.
        let mut writer = tokio::spawn(async move {
            while let Some(message) = queued.recv().await {
                let last = message.is_close();
                if write.send(message).await.is_err() || last {
                    break;
                }
            }
        });
        let mut heartbeat = tokio::time::interval(HEARTBEAT);
        heartbeat.tick().await;
        let mut alive = true;
        loop {
            tokio::select! {
                message = read.next() => match message {
                    Some(Ok(Message::Pong(_))) => alive = true,
                    Some(Ok(message @ (Message::Text(_) | Message::Binary(_)))) => {
                        let text = String::from_utf8_lossy(&message.into_data()).into_owned();
                        // Only attaching starts a server, so only then do the
                        // live bounds matter.
                        let limits = if text.contains("lsp-attach") {
                            match self.context(&repo).await {
                                Ok(context) => context.limits(),
                                Err(error) => {
                                    eprintln!("[coc-server] asking Node for the language server limits: {error}");
                                    let _ = send.send(close(1011, "Internal server error"));
                                    break;
                                }
                            }
                        } else {
                            context.limits()
                        };
                        host.client_text(id.clone(), text, limits);
                    }
                    Some(Ok(Message::Ping(_) | Message::Frame(_))) => {}
                    Some(Ok(Message::Close(_)) | Err(_)) | None => break,
                },
                _ = heartbeat.tick() => {
                    if !std::mem::take(&mut alive) {
                        writer.abort();
                        break;
                    }
                    let _ = send.send(Message::Ping(Bytes::new()));
                }
                // The connection failed, or the server closed it.
                _ = &mut writer => break,
            }
        }
        self.0.state().clients.remove(&id);
        host.client_closed(id);
        // What is still queued goes out; the writer ends with its last sender.
    }

    /// Serve Node's calls and the sockets it hands on.
    pub fn register(&self, registry: &mut internal::Registry) {
        macro_rules! serve {
            ($op:literal, |$servers:ident, $repo:ident, $session:ident| $work:expr) => {
                let servers = self.clone();
                registry.register(StoreId::LanguageServers.as_str(), $op, move |body| {
                    let $servers = servers.clone();
                    async move {
                        let text = |key: &str| body[key].as_str().unwrap_or_default().to_owned();
                        let ($repo, $session) = (text("repoId"), text("sessionId"));
                        $work.map_err(|error| ChannelError::new(ErrorCode::Internal, error))
                    }
                });
            };
        }
        serve!("states", |servers, repo, _session| servers.states(&repo).await.map(Value::from));
        serve!("retry", |servers, repo, session| {
            servers.retry(&repo, &session).await.map(Value::from)
        });
        serve!("config-changed", |servers, repo, _session| {
            servers.config_changed(&repo).await.map(Value::from)
        });
        serve!("dispose", |servers, repo, _session| {
            servers.dispose_workspace(&repo).await.map(Value::from)
        });
        registry.accept_sockets("language-server", self.sockets());
    }

    /// Answer the editors' live connections here.
    pub fn accept(&self, registry: &mut Registry) {
        registry.accept_sockets(SOCKET_PATH, self.sockets());
    }
}

fn close(code: u16, reason: &'static str) -> Message {
    Message::Close(Some(CloseFrame { code: code.into(), reason: reason.into() }))
}
