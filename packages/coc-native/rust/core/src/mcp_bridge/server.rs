//! The bridge's loopback HTTP server.
//!
//! Routes (all `POST`, bearer token required):
//!
//! - `/mcp`: one Streamable HTTP MCP message. Answered as JSON, except
//!   `tools/call`, which is answered as an SSE stream that sends a comment
//!   every heartbeat until the result is ready, so clients with idle timeouts
//!   stay connected while a blocking tool (`ask_user`) waits on the user.
//!   Notifications and client responses get `202` and no body.
//! - `/list`: `{ "tools": [...] }` for the stdio bridge child.
//! - `/call`: `{ name, arguments }` -> the tool's result, for the stdio bridge.
//!
//! Nothing here times out: a tool call can wait for days on the user. The
//! server binds `127.0.0.1` only, starts with the first registration and stops
//! accepting when the last one is removed.

use std::collections::HashMap;
use std::convert::Infallible;
use std::future::IntoFuture;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use axum::body::Body;
use axum::extract::{Request, State};
use axum::middleware::{from_fn_with_state, Next};
use axum::response::Response;
use axum::routing::post;
use axum::{Extension, Router};
use bytes::Bytes;
use http_body_util::{BodyExt, LengthLimitError, Limited};
use hyper::header::{HeaderValue, ALLOW, AUTHORIZATION, CACHE_CONTROL, CONNECTION, CONTENT_TYPE};
use hyper::{HeaderMap, Method, StatusCode, Uri};
use serde_json::{json, Value};
use tokio::sync::{mpsc, oneshot};

use super::protocol::{fail, handle_message, is_notification, INVALID_REQUEST};
use super::{HostRequest, ToolHost};

/// Interval of SSE keep-alive comments while a `/mcp` tools/call is pending.
pub const MCP_HEARTBEAT_MS: u64 = 15_000;

const MAX_BODY_BYTES: usize = 16 * 1024 * 1024;

/// What a registration gives the provider's MCP config.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BridgeRegistration {
    /// The bearer token to send on every request.
    pub token: String,
    /// `http://127.0.0.1:<port>`.
    pub endpoint: String,
    /// `<endpoint>/mcp`.
    pub mcp_url: String,
}

struct Running {
    port: u16,
    stop: oneshot::Sender<()>,
}

#[derive(Default)]
struct Hosts {
    hosts: HashMap<String, ToolHost>,
    running: Option<Running>,
}

/// One bridge server and its registered tool runtimes.
#[derive(Clone)]
pub struct McpBridge {
    state: Arc<Mutex<Hosts>>,
    heartbeat: Duration,
}

impl Default for McpBridge {
    fn default() -> Self {
        Self::new(Duration::from_millis(MCP_HEARTBEAT_MS))
    }
}

impl McpBridge {
    pub fn new(heartbeat: Duration) -> Self {
        Self { state: Arc::default(), heartbeat }
    }

    /// Number of registered runtimes.
    pub fn active_count(&self) -> usize {
        self.state.lock().unwrap().hosts.len()
    }

    /// The base URL while the server is listening.
    pub fn endpoint(&self) -> Option<String> {
        self.state.lock().unwrap().running.as_ref().map(|r| endpoint_for(r.port))
    }

    /// Register a turn's tool runtime, starting the server if it is not
    /// running. Must be called inside a Tokio runtime with IO enabled.
    pub fn register(&self, host: ToolHost) -> std::io::Result<BridgeRegistration> {
        let mut state = self.state.lock().unwrap();
        let port = match &state.running {
            Some(running) => running.port,
            None => {
                let running = self.start()?;
                let port = running.port;
                state.running = Some(running);
                port
            }
        };
        let token = new_token();
        state.hosts.insert(token.clone(), host);
        let endpoint = endpoint_for(port);
        Ok(BridgeRegistration { mcp_url: format!("{endpoint}/mcp"), endpoint, token })
    }

    /// Remove a registration; the last one stops the server. Calls already
    /// running finish on their open connections.
    pub fn unregister(&self, token: &str) -> bool {
        let mut state = self.state.lock().unwrap();
        if state.hosts.remove(token).is_none() {
            return false;
        }
        if state.hosts.is_empty() {
            stop(&mut state);
        }
        true
    }

    /// Drop every registration and stop the server.
    pub fn close_all(&self) {
        let mut state = self.state.lock().unwrap();
        state.hosts.clear();
        stop(&mut state);
    }

    fn start(&self) -> std::io::Result<Running> {
        let listener = std::net::TcpListener::bind(("127.0.0.1", 0))?;
        listener.set_nonblocking(true)?;
        let port = listener.local_addr()?.port();
        let listener = tokio::net::TcpListener::from_std(listener)?;
        let (stop, stopped) = oneshot::channel::<()>();
        let served = axum::serve(listener, self.routes()).with_graceful_shutdown(async move {
            let _ = stopped.await;
        });
        tokio::spawn(served.into_future());
        Ok(Running { port, stop })
    }

    fn routes(&self) -> Router {
        Router::new()
            .route("/mcp", post(mcp))
            .route("/list", post(list))
            .route("/call", post(call))
            .fallback(unknown_path)
            .layer(from_fn_with_state(self.clone(), find_host))
            .with_state(self.clone())
    }

    fn host_for(&self, headers: &HeaderMap) -> Option<ToolHost> {
        let token = bearer_token(headers.get(AUTHORIZATION)?.to_str().ok()?);
        self.state.lock().unwrap().hosts.get(token).cloned()
    }
}

/// Lets only a `POST` with a registered token through, and hands its host on.
async fn find_host(State(bridge): State<McpBridge>, mut request: Request, next: Next) -> Response {
    if request.method() != Method::POST {
        // Stateless MCP: no server-initiated GET stream and no session to DELETE.
        let mut response = refuse(StatusCode::METHOD_NOT_ALLOWED, "Method not allowed");
        response.headers_mut().insert(ALLOW, HeaderValue::from_static("POST"));
        return response;
    }
    let Some(host) = bridge.host_for(request.headers()) else {
        return refuse(StatusCode::UNAUTHORIZED, "Unknown or missing bridge token");
    };
    request.extensions_mut().insert(host);
    next.run(request).await
}

async fn unknown_path(uri: Uri) -> Response {
    refuse(StatusCode::NOT_FOUND, &format!("Unknown path: {}", uri.path()))
}

async fn list(Extension(host): Extension<ToolHost>, body: Body) -> Response {
    if let Err(message) = read_json_body(body).await {
        return refuse(StatusCode::INTERNAL_SERVER_ERROR, &message);
    }
    match host(HostRequest::List).await {
        Ok(reply) => {
            let tools =
                reply.get("tools").filter(|t| t.is_array()).cloned().unwrap_or_else(|| json!([]));
            json_response(StatusCode::OK, &json!({ "tools": tools }))
        }
        Err(message) => refuse(StatusCode::INTERNAL_SERVER_ERROR, &message),
    }
}

async fn call(Extension(host): Extension<ToolHost>, body: Body) -> Response {
    let body = match read_json_body(body).await {
        Ok(body) => body,
        Err(message) => return refuse(StatusCode::INTERNAL_SERVER_ERROR, &message),
    };
    let name = body.get("name").and_then(Value::as_str).unwrap_or("").to_owned();
    if name.is_empty() {
        return refuse(StatusCode::BAD_REQUEST, "Missing tool name");
    }
    let arguments = match body.get("arguments") {
        None | Some(Value::Null) => json!({}),
        Some(arguments) => arguments.clone(),
    };
    match host(HostRequest::Call { name, arguments }).await {
        Ok(result) => json_response(StatusCode::OK, &result),
        Err(message) => refuse(StatusCode::INTERNAL_SERVER_ERROR, &message),
    }
}

async fn mcp(
    State(bridge): State<McpBridge>,
    Extension(host): Extension<ToolHost>,
    body: Body,
) -> Response {
    let message = match read_json_body(body).await {
        Ok(message) => message,
        Err(message) => return refuse(StatusCode::INTERNAL_SERVER_ERROR, &message),
    };
    if !message.is_object() {
        return json_response(
            StatusCode::BAD_REQUEST,
            &fail(&Value::Null, INVALID_REQUEST, "Expected one JSON-RPC message"),
        );
    }
    // Notifications and client responses carry no id and get no reply.
    if is_notification(&message) || !message.get("method").is_some_and(Value::is_string) {
        return Response::builder().status(StatusCode::ACCEPTED).body(Body::empty()).unwrap();
    }
    if message.get("method").and_then(Value::as_str) != Some("tools/call") {
        let reply = handle_message(&host, &message).await.unwrap_or(Value::Null);
        return json_response(StatusCode::OK, &reply);
    }

    let (frames, receiver) = mpsc::channel::<Bytes>(4);
    let answer = futures_util::stream::unfold(receiver, |mut receiver| async {
        receiver.recv().await.map(|frame| (Ok::<_, Infallible>(frame), receiver))
    });
    let heartbeat = bridge.heartbeat;
    tokio::spawn(async move {
        let call = handle_message(&host, &message);
        tokio::pin!(call);
        let mut ticks =
            tokio::time::interval_at(tokio::time::Instant::now() + heartbeat, heartbeat);
        let reply = loop {
            tokio::select! {
                reply = &mut call => break reply,
                _ = ticks.tick() => {
                    // A closed client still lets the call finish: the
                    // tool runs in the host either way.
                    let _ = frames.send(Bytes::from_static(b": keep-alive\n\n")).await;
                }
            }
        };
        let reply = reply.unwrap_or(Value::Null);
        let _ = frames.send(Bytes::from(format!("event: message\ndata: {reply}\n\n"))).await;
    });
    Response::builder()
        .status(StatusCode::OK)
        .header(CONTENT_TYPE, "text/event-stream")
        .header(CACHE_CONTROL, "no-cache")
        .header(CONNECTION, "keep-alive")
        .body(Body::from_stream(answer))
        .unwrap()
}

fn stop(state: &mut Hosts) {
    if let Some(running) = state.running.take() {
        let _ = running.stop.send(());
    }
}

fn endpoint_for(port: u16) -> String {
    format!("http://127.0.0.1:{port}")
}

fn new_token() -> String {
    let mut bytes = Vec::with_capacity(32);
    bytes.extend_from_slice(uuid::Uuid::new_v4().as_bytes());
    bytes.extend_from_slice(uuid::Uuid::new_v4().as_bytes());
    // v4 UUIDs fix 6 bits each; 24 bytes of the 32 still carry well over
    // 128 random bits.
    bytes.iter().take(24).map(|b| format!("{b:02x}")).collect()
}

/// `Bearer <token>` (any case) or the bare header value.
fn bearer_token(header: &str) -> &str {
    let header = header.trim();
    if header.len() > 6 && header[..6].eq_ignore_ascii_case("bearer") {
        let rest = &header[6..];
        if rest.starts_with(|c: char| c.is_whitespace()) {
            let token = rest.trim_start();
            if !token.is_empty() {
                return token;
            }
        }
    }
    header
}

async fn read_json_body(body: Body) -> Result<Value, String> {
    let bytes = match Limited::new(body, MAX_BODY_BYTES).collect().await {
        Ok(body) => body.to_bytes(),
        Err(error) if error.is::<LengthLimitError>() => return Err("Request body too large".into()),
        Err(error) => return Err(error.to_string()),
    };
    if bytes.is_empty() {
        return Ok(json!({}));
    }
    serde_json::from_slice(&bytes).map_err(|e| e.to_string())
}

fn refuse(status: StatusCode, message: &str) -> Response {
    json_response(status, &json!({ "error": message }))
}

fn json_response(status: StatusCode, payload: &Value) -> Response {
    Response::builder()
        .status(status)
        .header(CONTENT_TYPE, "application/json")
        .body(Body::from(payload.to_string()))
        .unwrap()
}

#[cfg(test)]
mod tests;
