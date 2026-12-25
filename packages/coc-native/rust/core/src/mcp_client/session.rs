//! One connection to an MCP server.

use std::collections::HashMap;
use std::path::Path;
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, OnceLock, PoisonError};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use coc_base::CancellationToken;
use tokio::sync::oneshot;

use super::http::Http;
use super::sse::Sse;
use super::stdio::Stdio;
use super::Endpoint;
use crate::jsonrpc_stdio::wire;
use crate::mcp_oauth::read_mcp_server_auth;
use crate::transcripts::json::Json;

/// How long a request after the handshake may take.
pub const REQUEST_TIMEOUT: Duration = Duration::from_secs(60);

const PROTOCOL_VERSION: &str = "2025-11-25";
const PROTOCOL_VERSIONS: [&str; 5] =
    [PROTOCOL_VERSION, "2025-06-18", "2025-03-26", "2024-11-05", "2024-10-07"];
const ABORTED: &str = "AbortError: This operation was aborted";
const INITIALIZED: &str = "notifications/initialized";

/// Why a request failed.
#[derive(Clone, Debug, PartialEq)]
pub struct McpError {
    text: String,
    /// A JSON-RPC error code or an HTTP status.
    code: Option<f64>,
}

impl McpError {
    pub fn new(text: impl Into<String>) -> Self {
        Self { text: text.into(), code: None }
    }

    pub fn rpc(code: f64, message: &str) -> Self {
        let text = format!("MCP error {}: {message}", wire::json_number(code));
        Self { text, code: Some(code) }
    }

    pub fn status(status: u16, text: impl Into<String>) -> Self {
        Self { text: text.into(), code: Some(f64::from(status)) }
    }

    pub fn cancelled() -> Self {
        Self::rpc(-32001.0, ABORTED)
    }

    fn timed_out() -> Self {
        Self::rpc(-32001.0, "Request timed out")
    }

    fn closed() -> Self {
        Self::rpc(-32000.0, "Connection closed")
    }

    pub fn text(&self) -> &str {
        &self.text
    }

    pub fn is_unauthorized(&self) -> bool {
        self.code == Some(401.0) || self.text.contains("(HTTP 401)")
    }
}

type Answer = Result<Json, McpError>;

/// The requests that wait for an answer, which a transport delivers to.
#[derive(Default)]
pub struct Inbox(Mutex<Pending>);

#[derive(Default)]
struct Pending {
    closed: bool,
    requests: HashMap<u32, oneshot::Sender<Answer>>,
}

/// What a message from the server asks for.
pub enum Delivered {
    Nothing,
    /// The answer to a request, so nothing more of it follows.
    Response,
    /// The line to send back to a request of the server.
    Reply(String),
}

impl Inbox {
    fn lock(&self) -> MutexGuard<'_, Pending> {
        self.0.lock().unwrap_or_else(PoisonError::into_inner)
    }

    fn expect(&self, id: u32) -> oneshot::Receiver<Answer> {
        let (sender, answer) = oneshot::channel();
        let mut pending = self.lock();
        if !pending.closed {
            pending.requests.insert(id, sender);
        }
        answer
    }

    fn forget(&self, id: u32) {
        self.lock().requests.remove(&id);
    }

    /// Takes a message off the wire. Anything malformed is ignored.
    pub fn deliver(&self, message: &Json) -> Delivered {
        if message.get("jsonrpc").and_then(Json::as_str) != Some("2.0") {
            return Delivered::Nothing;
        }
        let id = message.get("id");
        if let Some(method) = message.get("method").and_then(Json::as_str) {
            // The client offers the server nothing, so it only answers pings.
            return match id {
                None => Delivered::Nothing,
                Some(id) if method == "ping" => {
                    Delivered::Reply(wire::result_line(&id.stringify(), "{}"))
                }
                Some(id) => {
                    let id = id.stringify();
                    Delivered::Reply(wire::error_line(&id, -32601.0, "Method not found"))
                }
            };
        }
        let id = match id {
            Some(Json::Num(id)) if id.fract() == 0.0 && (0.0..=u32::MAX.into()).contains(id) => {
                *id as u32
            }
            _ => return Delivered::Nothing,
        };
        let answer = match (message.get("result"), message.get("error")) {
            (Some(result), _) => Ok(result.clone()),
            (None, Some(error)) => {
                let code = match error.get("code") {
                    Some(Json::Num(code)) => *code,
                    _ => return Delivered::Nothing,
                };
                let message = error.get("message").and_then(Json::as_str).unwrap_or_default();
                Err(McpError::rpc(code, message))
            }
            _ => return Delivered::Nothing,
        };
        if let Some(sender) = self.lock().requests.remove(&id) {
            let _ = sender.send(answer);
        }
        Delivered::Response
    }

    /// The connection is gone: every request fails, later ones too.
    pub fn close(&self) {
        let mut pending = self.lock();
        pending.closed = true;
        pending.requests.clear();
    }
}

enum Transport {
    Stdio(Stdio),
    Http(Arc<Http>),
    Sse(Arc<Sse>),
}

impl Transport {
    /// Sends one line of [`wire`].
    async fn send(&self, line: String, method: &str) -> Result<(), McpError> {
        match self {
            Transport::Stdio(stdio) => {
                stdio.send(line);
                Ok(())
            }
            Transport::Http(http) => {
                let kind = match method {
                    INITIALIZED => super::http::Kind::Initialized,
                    _ if method.starts_with("notifications/") => super::http::Kind::Notification,
                    _ => super::http::Kind::Request,
                };
                http.send(line, kind).await
            }
            Transport::Sse(sse) => sse.send(line).await,
        }
    }
}

struct Inner {
    transport: Transport,
    inbox: Arc<Inbox>,
    next: AtomicU32,
    /// What the server calls itself.
    name: OnceLock<String>,
}

/// A connected server. Dropping it ends the connection at once.
pub struct Session(Arc<Inner>);

impl Session {
    pub async fn connect(
        endpoint: Endpoint,
        token_cache: &Path,
        timeout: Duration,
        cancel: &CancellationToken,
    ) -> Result<Session, McpError> {
        let inbox = Arc::<Inbox>::default();
        let transport = match endpoint {
            Endpoint::Stdio { command, args, env, cwd } => {
                Transport::Stdio(Stdio::start(command, args, env, cwd, Arc::clone(&inbox))?)
            }
            Endpoint::Http { url, headers } => {
                let headers = with_token(&url, headers, token_cache);
                Transport::Http(Http::new(&url, &headers, Arc::clone(&inbox))?)
            }
            Endpoint::Sse { url, headers } => {
                let headers = with_token(&url, headers, token_cache);
                let start = Sse::start(&url, &headers, Arc::clone(&inbox));
                Transport::Sse(tokio::select! {
                    started = start => started?,
                    () = tokio::time::sleep(timeout) => return Err(McpError::timed_out()),
                    () = cancel.cancelled() => return Err(McpError::cancelled()),
                })
            }
        };
        let session = Session(Arc::new(Inner {
            transport,
            inbox,
            next: AtomicU32::new(0),
            name: OnceLock::new(),
        }));
        if let Err(error) = session.initialize(timeout, cancel).await {
            session.close().await;
            return Err(error);
        }
        Ok(session)
    }

    async fn initialize(
        &self,
        timeout: Duration,
        cancel: &CancellationToken,
    ) -> Result<(), McpError> {
        let text = |text: &str| Json::Str(text.to_owned());
        let params = Json::Obj(vec![
            ("protocolVersion".to_owned(), text(PROTOCOL_VERSION)),
            ("capabilities".to_owned(), Json::Obj(Vec::new())),
            (
                "clientInfo".to_owned(),
                Json::Obj(vec![
                    ("name".to_owned(), text("coc-run-tool-script")),
                    ("version".to_owned(), text("1.0.0")),
                ]),
            ),
        ]);
        let result = self.request("initialize", Some(&params), timeout, cancel).await?;
        let Some(version) = result.get("protocolVersion").and_then(Json::as_str) else {
            return Err(McpError::new("Server sent invalid initialize result"));
        };
        if !PROTOCOL_VERSIONS.contains(&version) {
            return Err(McpError::new(format!(
                "Server's protocol version is not supported: {version}"
            )));
        }
        let name = result.get("serverInfo").and_then(|info| info.get("name"));
        if let Some(name) = name.and_then(Json::as_str) {
            let _ = self.0.name.set(name.to_owned());
        }
        match &self.0.transport {
            Transport::Stdio(_) => {}
            Transport::Http(http) => http.set_protocol_version(version),
            Transport::Sse(sse) => sse.set_protocol_version(version),
        }
        let initialized = wire::notification_line(INITIALIZED, None);
        self.0.transport.send(initialized, INITIALIZED).await
    }

    pub fn server_name(&self) -> Option<&str> {
        self.0.name.get().map(String::as_str)
    }

    pub async fn request(
        &self,
        method: &str,
        params: Option<&Json>,
        timeout: Duration,
        cancel: &CancellationToken,
    ) -> Answer {
        if cancel.is_cancelled() {
            return Err(McpError::cancelled());
        }
        let id = self.0.next.fetch_add(1, Ordering::Relaxed);
        let answer = self.0.inbox.expect(id);
        let params = params.map(Json::stringify);
        let line = wire::request_line(id, method, params.as_deref());
        let exchange = async {
            self.0.transport.send(line, method).await?;
            answer.await.unwrap_or_else(|_| Err(McpError::closed()))
        };
        let (gave_up, reason) = tokio::select! {
            answer = exchange => {
                self.0.inbox.forget(id);
                return answer;
            }
            () = tokio::time::sleep(timeout) => {
                let error = McpError::timed_out();
                let reason = format!("McpError: {}", error.text());
                (error, reason)
            }
            () = cancel.cancelled() => (McpError::cancelled(), ABORTED.to_owned()),
        };
        self.0.inbox.forget(id);
        let reason = wire::json_string(&reason);
        let params = format!(r#"{{"requestId":{id},"reason":{reason}}}"#);
        let inner = Arc::clone(&self.0);
        tokio::spawn(async move {
            let method = "notifications/cancelled";
            let line = wire::notification_line(method, Some(&params));
            let _ = inner.transport.send(line, method).await;
        });
        Err(gave_up)
    }

    /// Ends the connection. Resolves once a stdio server's process is gone or
    /// was killed.
    pub async fn close(&self) {
        self.0.inbox.close();
        match &self.0.transport {
            Transport::Stdio(stdio) => stdio.close().await,
            Transport::Http(http) => http.close(),
            Transport::Sse(sse) => sse.close(),
        }
    }
}

impl Drop for Session {
    fn drop(&mut self) {
        match &self.0.transport {
            Transport::Stdio(stdio) => stdio.kill(),
            Transport::Http(http) => http.close(),
            Transport::Sse(sse) => sse.close(),
        }
    }
}

/// The configured headers, plus the cached access token when they do not
/// authorize the client themselves.
fn with_token(
    url: &str,
    mut headers: Vec<(String, String)>,
    token_cache: &Path,
) -> Vec<(String, String)> {
    if !headers.iter().any(|(name, _)| name.eq_ignore_ascii_case("authorization")) {
        let now = SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default();
        let auth = read_mcp_server_auth(Some(url), None, token_cache, now.as_secs_f64() * 1000.0);
        if let Some(token) = auth.access_token {
            headers.push(("Authorization".to_owned(), format!("Bearer {token}")));
        }
    }
    headers
}
