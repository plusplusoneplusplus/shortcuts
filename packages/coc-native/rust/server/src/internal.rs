//! The internal channel: store calls from the Node child to this front.
//!
//! A store has one owner (`coc_base::store_owner`); when that owner is
//! `coc-server`, the Node server reaches the store through this channel and
//! never opens it itself. The channel listens on its own loopback port (given
//! to the child as `COC_FRONT_INTERNAL_PORT`), separate from the public port,
//! and serves:
//!
//! - `POST /__coc_internal/v1/ping`: answers `{"result":{"protocol":1,...}}`.
//! - `POST /__coc_internal/v1/listening`: `{"port":n}`, the loopback port the
//!   child's HTTP server got. Only the child knows the secret, so this names
//!   the one server the front may proxy to. The first answer counts.
//! - `POST /__coc_internal/v1/hold`: never answers. The child keeps this call
//!   open for as long as it runs: the system closes the connection however
//!   this process ends, a kill included, and the child then stops too.
//! - `POST /__coc_internal/v1/store/<store>/<op>`: a JSON body in, the
//!   handler's JSON answer out as `{"result": ...}`.
//! - The same path for a streamed operation ([`Registry::register_stream`],
//!   e.g. `codex_turns/run`, `codex_turns.rs`): a JSON body in, and once the
//!   handler accepted it, a 200 answer of type `application/x-ndjson` whose
//!   lines are the handler's JSON values, sent as they come. The answer ends
//!   when the handler drops its sender; a client that goes away closes the
//!   handler's receiver ([`mpsc::Sender::closed`]), so the handler can stop
//!   its work. A refusal before the stream starts is the usual error answer.
//! - `GET /__coc_internal/v1/<route>?…`: a WebSocket the child has checked, for
//!   what this front runs ([`Registry::accept_sockets`]): `terminal`
//!   (`terminals`) and `language-server` (`language_servers`).
//!
//! Errors are `{"error":{"code","message"}}` with a matching HTTP status
//! ([`ErrorCode`]). Every request must come from a loopback peer (else 403)
//! and carry `X-Coc-Front: <secret>`, the per-launch secret the child also
//! gets in `COC_FRONT_SECRET` (else 401), and no `X-Forwarded-For`: a request
//! somebody forwarded is not the child's own (else 401). The secret is compared
//! in constant time and never logged. The handlers come from the stores this front
//! owns (`stores`).

use std::collections::HashMap;
use std::convert::Infallible;
use std::future::Future;
use std::net::{Ipv4Addr, SocketAddr};
use std::pin::Pin;
use std::sync::Arc;
use std::time::Duration;

use bytes::Bytes;
use http_body_util::{BodyExt, Either, Full, Limited};
use hyper::body::{Frame, Incoming};
use hyper::header::{self, HeaderValue};
use hyper::{Method, Request, Response, StatusCode};
use hyper_util::rt::TokioIo;
use serde::de::DeserializeOwned;
use serde_json::{json, Value};
use tokio::net::TcpListener;
use tokio::sync::{mpsc, watch};

use crate::proxy::FRONT_HEADER;
use crate::websocket::SocketHandler;

/// The framing version, the first path segment after the prefix.
pub const PROTOCOL_VERSION: u32 = 1;
/// Every internal path starts with this.
pub const PATH_PREFIX: &str = "/__coc_internal/v1/";
/// The response header that names the framing version.
pub const VERSION_HEADER: &str = "x-coc-internal-version";
/// Largest request body a handler gets, and the largest answer the client
/// reads. A chat message carries up to ten images of 10 MiB, in base64.
pub const MAX_BODY: usize = 144 * 1024 * 1024;
/// How long a request body may take to arrive.
const BODY_TIMEOUT: Duration = Duration::from_secs(30);
/// How much of a refused request's body is read and dropped before the answer.
const DRAIN_LIMIT: usize = 64 * 1024;
/// How long a refused request's body may take to arrive.
const DRAIN_TIMEOUT: Duration = Duration::from_secs(2);

/// The error codes of the framing, each with its HTTP status. The TypeScript
/// client (`src/internal-channel.ts`) maps them back; `Unavailable` is the
/// client's own code for "the front is not there".
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ErrorCode {
    Unauthenticated,
    PermissionDenied,
    NotFound,
    MethodNotAllowed,
    InvalidArgument,
    TooLarge,
    Unavailable,
    Internal,
}

impl ErrorCode {
    pub fn as_str(self) -> &'static str {
        match self {
            ErrorCode::Unauthenticated => "unauthenticated",
            ErrorCode::PermissionDenied => "permission_denied",
            ErrorCode::NotFound => "not_found",
            ErrorCode::MethodNotAllowed => "method_not_allowed",
            ErrorCode::InvalidArgument => "invalid_argument",
            ErrorCode::TooLarge => "too_large",
            ErrorCode::Unavailable => "unavailable",
            ErrorCode::Internal => "internal",
        }
    }

    pub fn status(self) -> StatusCode {
        match self {
            ErrorCode::Unauthenticated => StatusCode::UNAUTHORIZED,
            ErrorCode::PermissionDenied => StatusCode::FORBIDDEN,
            ErrorCode::NotFound => StatusCode::NOT_FOUND,
            ErrorCode::MethodNotAllowed => StatusCode::METHOD_NOT_ALLOWED,
            ErrorCode::InvalidArgument => StatusCode::BAD_REQUEST,
            ErrorCode::TooLarge => StatusCode::PAYLOAD_TOO_LARGE,
            ErrorCode::Unavailable => StatusCode::SERVICE_UNAVAILABLE,
            ErrorCode::Internal => StatusCode::INTERNAL_SERVER_ERROR,
        }
    }
}

/// A handler's failure, sent back as `{"error":{"code","message"}}`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ChannelError {
    pub code: ErrorCode,
    pub message: String,
}

impl ChannelError {
    pub fn new(code: ErrorCode, message: impl Into<String>) -> Self {
        Self { code, message: message.into() }
    }
}

/// An operation's request body as `T`.
pub fn argument<T: DeserializeOwned>(body: Value) -> Result<T, ChannelError> {
    serde_json::from_value(body)
        .map_err(|error| ChannelError::new(ErrorCode::InvalidArgument, error.to_string()))
}

type HandlerFuture = Pin<Box<dyn Future<Output = Result<Value, ChannelError>> + Send>>;
/// A store operation: the request's JSON body in, the result out.
pub type Handler = Arc<dyn Fn(Value) -> HandlerFuture + Send + Sync>;

/// A streamed operation's lines, as the handler sends them.
pub type Lines = mpsc::Receiver<Value>;
type StreamFuture = Pin<Box<dyn Future<Output = Result<Lines, ChannelError>> + Send>>;
/// A streamed operation: the request's JSON body in, its lines out.
pub type StreamHandler = Arc<dyn Fn(Value) -> StreamFuture + Send + Sync>;

/// The store operations this front serves, by `(store, op)`.
#[derive(Clone, Default)]
pub struct Registry {
    handlers: HashMap<(String, String), Handler>,
    sockets: HashMap<&'static str, SocketHandler>,
    streams: HashMap<(String, String), StreamHandler>,
}

impl Registry {
    /// Serve `op` on `store`; a later registration of the same pair wins.
    pub fn register<F, Fut>(&mut self, store: &str, op: &str, handler: F)
    where
        F: Fn(Value) -> Fut + Send + Sync + 'static,
        Fut: Future<Output = Result<Value, ChannelError>> + Send + 'static,
    {
        let handler: Handler = Arc::new(move |body| Box::pin(handler(body)));
        self.handlers.insert((store.to_owned(), op.to_owned()), handler);
    }

    /// Serve `op` on `store` as a stream of JSON lines; a later
    /// registration of the same pair wins.
    pub fn register_stream<F, Fut>(&mut self, store: &str, op: &str, handler: F)
    where
        F: Fn(Value) -> Fut + Send + Sync + 'static,
        Fut: Future<Output = Result<Lines, ChannelError>> + Send + 'static,
    {
        let handler: StreamHandler = Arc::new(move |body| Box::pin(handler(body)));
        self.streams.insert((store.to_owned(), op.to_owned()), handler);
    }

    pub fn get(&self, store: &str, op: &str) -> Option<&Handler> {
        self.handlers.get(&(store.to_owned(), op.to_owned()))
    }

    /// Hand the WebSockets of a route to `handler`.
    pub fn accept_sockets(&mut self, route: &'static str, handler: SocketHandler) {
        self.sockets.insert(route, handler);
    }

    pub fn get_stream(&self, store: &str, op: &str) -> Option<&StreamHandler> {
        self.streams.get(&(store.to_owned(), op.to_owned()))
    }

    pub fn is_empty(&self) -> bool {
        self.handlers.is_empty() && self.streams.is_empty()
    }
}

/// The secret every request must present, kept as bytes for the comparison.
#[derive(Clone)]
pub struct Secret(Arc<[u8]>);

impl Secret {
    pub fn new(secret: &str) -> Self {
        Self(Arc::from(secret.as_bytes()))
    }

    /// Constant-time in the presented value's content (its length, the same
    /// for every launch, is not secret).
    pub fn matches(&self, presented: &[u8]) -> bool {
        constant_time_eq(&self.0, presented)
    }
}

impl std::fmt::Debug for Secret {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("Secret(<redacted>)")
    }
}

/// Byte-wise equality whose time does not depend on where the inputs differ.
pub fn constant_time_eq(expected: &[u8], presented: &[u8]) -> bool {
    if expected.len() != presented.len() || expected.is_empty() {
        return false;
    }
    let diff = expected.iter().zip(presented).fold(0u8, |acc, (a, b)| acc | (a ^ b));
    std::hint::black_box(diff) == 0
}

/// True for 127.0.0.0/8, ::1 and IPv4-mapped loopback.
pub fn is_loopback_peer(peer: &SocketAddr) -> bool {
    match peer.ip() {
        std::net::IpAddr::V4(ip) => ip.is_loopback(),
        std::net::IpAddr::V6(ip) => {
            ip.is_loopback() || ip.to_ipv4_mapped().is_some_and(|v4| v4.is_loopback())
        }
    }
}

/// A listener on a free 127.0.0.1 port for [`serve`].
pub async fn bind_loopback() -> std::io::Result<TcpListener> {
    TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await
}

struct Shared {
    listening: watch::Sender<Option<u16>>,
    secret: Secret,
    registry: Registry,
}

/// Answer internal calls on `listener` until the task is dropped. `listening`
/// gets the port the child says it listens on.
pub async fn serve(
    listener: TcpListener,
    secret: Secret,
    registry: Registry,
    listening: watch::Sender<Option<u16>>,
) {
    let shared = Arc::new(Shared { listening, secret, registry });
    loop {
        let (stream, peer) = match listener.accept().await {
            Ok(accepted) => accepted,
            Err(error) => {
                eprintln!("[coc-server] internal channel accept failed: {error}");
                tokio::time::sleep(Duration::from_millis(50)).await;
                continue;
            }
        };
        let _ = stream.set_nodelay(true);
        let shared = Arc::clone(&shared);
        tokio::spawn(async move {
            let service = hyper::service::service_fn(move |req| {
                let shared = Arc::clone(&shared);
                async move { Ok::<_, Infallible>(handle(&shared, req, peer).await) }
            });
            let _ = hyper::server::conn::http1::Builder::new()
                .serve_connection(TokioIo::new(stream), service)
                .with_upgrades()
                .await;
        });
    }
}

/// An internal answer: whole, or a stream of JSON lines.
pub type Answer = Either<Full<Bytes>, LineBody>;

/// A streamed answer's body: one JSON value per line.
pub struct LineBody {
    lines: Lines,
}

impl hyper::body::Body for LineBody {
    type Data = Bytes;
    type Error = Infallible;

    fn poll_frame(
        mut self: Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
    ) -> std::task::Poll<Option<Result<Frame<Bytes>, Infallible>>> {
        self.lines.poll_recv(cx).map(|line| {
            line.map(|value| {
                let mut text = value.to_string();
                text.push('\n');
                Ok(Frame::data(Bytes::from(text)))
            })
        })
    }
}

async fn handle(shared: &Shared, req: Request<Incoming>, peer: SocketAddr) -> Response<Answer> {
    let route = req.uri().path().strip_prefix(PATH_PREFIX);
    if let Some(accept) = route.and_then(|route| shared.registry.sockets.get(route)) {
        return match authenticate(shared, req.headers(), peer) {
            Ok(()) => accept(req.map(drop)).map(Either::Left),
            Err(error) => refusal(&error),
        };
    }
    let (parts, body) = req.into_parts();
    let outcome = match check(shared, &parts, peer) {
        Ok(target) => match read_json(body).await {
            Ok(body) => match target {
                Target::Ping => Ok(ping(body)),
                Target::Listening => listening(shared, &body),
                Target::Hold => std::future::pending().await,
                Target::Store(handler) => handler(body).await,
                Target::Stream(handler) => match handler(body).await {
                    Ok(lines) => return stream_reply(lines),
                    Err(error) => Err(error),
                },
            },
            Err(error) => Err(error),
        },
        Err(error) => {
            drain(&parts, body).await;
            Err(error)
        }
    };
    match outcome {
        Ok(result) => reply(StatusCode::OK, &json!({ "result": result })),
        Err(error) => refusal(&error),
    }
}

fn refusal(error: &ChannelError) -> Response<Answer> {
    let body = json!({ "error": { "code": error.code.as_str(), "message": error.message } });
    reply(error.code.status(), &body)
}

/// What an accepted request calls.
enum Target {
    Ping,
    Listening,
    Hold,
    Store(Handler),
    Stream(StreamHandler),
}

/// The request is the child's own: the peer and the secret.
fn authenticate(
    shared: &Shared,
    headers: &hyper::HeaderMap,
    peer: SocketAddr,
) -> Result<(), ChannelError> {
    if !is_loopback_peer(&peer) {
        return Err(ChannelError::new(ErrorCode::PermissionDenied, "loopback peers only"));
    }
    let mut presented = headers.get_all(FRONT_HEADER).iter();
    let authenticated = match (presented.next(), presented.next()) {
        (Some(value), None) => shared.secret.matches(value.as_bytes()),
        _ => false,
    };
    if !authenticated || headers.contains_key("x-forwarded-for") {
        return Err(ChannelError::new(ErrorCode::Unauthenticated, "not sent by the Node server"));
    }
    Ok(())
}

/// Every check that needs only the request head: who sent it, the route, the
/// method and the declared length.
fn check(
    shared: &Shared,
    parts: &hyper::http::request::Parts,
    peer: SocketAddr,
) -> Result<Target, ChannelError> {
    authenticate(shared, &parts.headers, peer)?;
    let route = Route::parse(parts.uri.path())
        .ok_or_else(|| ChannelError::new(ErrorCode::NotFound, "unknown internal path"))?;
    if parts.method != Method::POST {
        return Err(ChannelError::new(ErrorCode::MethodNotAllowed, "internal calls are POST"));
    }
    let target = match &route {
        Route::Ping => Target::Ping,
        Route::Listening => Target::Listening,
        Route::Hold => Target::Hold,
        Route::Store { store, op } if shared.registry.get_stream(store, op).is_some() => {
            Target::Stream(shared.registry.get_stream(store, op).cloned().expect("checked"))
        }
        Route::Store { store, op } => {
            Target::Store(shared.registry.get(store, op).cloned().ok_or_else(|| {
                ChannelError::new(
                    ErrorCode::NotFound,
                    format!("no operation `{op}` on store `{store}`"),
                )
            })?)
        }
    };
    if declared_length(&parts.headers).is_some_and(|length| length > MAX_BODY as u64) {
        return Err(ChannelError::new(ErrorCode::TooLarge, format!("body over {MAX_BODY} bytes")));
    }
    Ok(target)
}

fn declared_length(headers: &hyper::HeaderMap) -> Option<u64> {
    headers
        .get(header::CONTENT_LENGTH)
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.parse::<u64>().ok())
}

/// Read and drop a refused request's body before answering. Closing a socket
/// with unread bytes in it resets the connection on macOS, and the client
/// then loses the answer. A body declared larger than [`DRAIN_LIMIT`] is left
/// unread: the connection closes either way.
async fn drain(parts: &hyper::http::request::Parts, body: Incoming) {
    if declared_length(&parts.headers).is_some_and(|length| length > DRAIN_LIMIT as u64) {
        return;
    }
    let _ = tokio::time::timeout(DRAIN_TIMEOUT, Limited::new(body, DRAIN_LIMIT).collect()).await;
}

/// `listening`: where the child's HTTP server is.
fn listening(shared: &Shared, body: &Value) -> Result<Value, ChannelError> {
    let port = body["port"].as_u64().and_then(|port| u16::try_from(port).ok());
    let port = port.filter(|port| *port != 0).ok_or_else(|| {
        ChannelError::new(ErrorCode::InvalidArgument, "`port` must be a number in 1..65535")
    })?;
    shared.listening.send_if_modified(|current| {
        let first = current.is_none();
        current.get_or_insert(port);
        first
    });
    Ok(Value::Null)
}

/// `ping`: the framing version and this binary's version.
fn ping(_body: Value) -> Value {
    json!({
        "protocol": PROTOCOL_VERSION,
        "server": "coc-server",
        "version": env!("CARGO_PKG_VERSION"),
    })
}

#[derive(Debug, PartialEq, Eq)]
enum Route {
    Ping,
    Listening,
    Hold,
    Store { store: String, op: String },
}

impl Route {
    fn parse(path: &str) -> Option<Route> {
        let rest = path.strip_prefix(PATH_PREFIX)?;
        if rest == "ping" {
            return Some(Route::Ping);
        }
        if rest == "listening" {
            return Some(Route::Listening);
        }
        if rest == "hold" {
            return Some(Route::Hold);
        }
        let mut parts = rest.strip_prefix("store/")?.split('/');
        let (store, op) = (parts.next()?, parts.next()?);
        let valid = |s: &str| {
            !s.is_empty() && s.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
        };
        if parts.next().is_some() || !valid(store) || !valid(op) {
            return None;
        }
        Some(Route::Store { store: store.to_owned(), op: op.to_owned() })
    }
}

/// The body as JSON; an empty body is `null`.
async fn read_json(body: Incoming) -> Result<Value, ChannelError> {
    let collected = tokio::time::timeout(BODY_TIMEOUT, Limited::new(body, MAX_BODY).collect())
        .await
        .map_err(|_| ChannelError::new(ErrorCode::InvalidArgument, "request body timed out"))?;
    let bytes = match collected {
        Ok(collected) => collected.to_bytes(),
        Err(error) if error.is::<http_body_util::LengthLimitError>() => {
            return Err(ChannelError::new(
                ErrorCode::TooLarge,
                format!("body over {MAX_BODY} bytes"),
            ))
        }
        Err(error) => {
            return Err(ChannelError::new(
                ErrorCode::InvalidArgument,
                format!("unreadable body: {error}"),
            ))
        }
    };
    if bytes.is_empty() {
        return Ok(Value::Null);
    }
    serde_json::from_slice(&bytes).map_err(|error| {
        ChannelError::new(ErrorCode::InvalidArgument, format!("body is not JSON: {error}"))
    })
}

fn reply(status: StatusCode, body: &Value) -> Response<Answer> {
    let mut res = Response::new(Either::Left(Full::new(Bytes::from(body.to_string()))));
    *res.status_mut() = status;
    let headers = res.headers_mut();
    headers.insert(header::CONTENT_TYPE, HeaderValue::from_static("application/json"));
    headers.insert(VERSION_HEADER, HeaderValue::from(PROTOCOL_VERSION));
    res
}

/// A streamed answer: 200, one JSON value per line.
fn stream_reply(lines: Lines) -> Response<Answer> {
    let mut res = Response::new(Either::Right(LineBody { lines }));
    let headers = res.headers_mut();
    headers.insert(header::CONTENT_TYPE, HeaderValue::from_static("application/x-ndjson"));
    headers.insert(VERSION_HEADER, HeaderValue::from(PROTOCOL_VERSION));
    res
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn compares_secrets_exactly() {
        let secret = Secret::new("abc123");
        assert!(secret.matches(b"abc123"));
        assert!(!secret.matches(b"abc124"));
        assert!(!secret.matches(b"abc12"));
        assert!(!secret.matches(b"abc1234"));
        assert!(!secret.matches(b""));
        assert!(!Secret::new("").matches(b""), "an empty secret never matches");
        assert_eq!(format!("{secret:?}"), "Secret(<redacted>)");
    }

    #[test]
    fn accepts_loopback_peers_only() {
        for peer in ["127.0.0.1:1", "127.8.9.10:1", "[::1]:1", "[::ffff:127.0.0.1]:1"] {
            assert!(is_loopback_peer(&peer.parse().unwrap()), "{peer}");
        }
        for peer in ["10.0.0.1:1", "0.0.0.0:1", "[::]:1", "[::ffff:10.0.0.1]:1", "[fe80::1]:1"] {
            assert!(!is_loopback_peer(&peer.parse().unwrap()), "{peer}");
        }
    }

    #[test]
    fn parses_routes() {
        assert_eq!(Route::parse("/__coc_internal/v1/ping"), Some(Route::Ping));
        assert_eq!(Route::parse("/__coc_internal/v1/listening"), Some(Route::Listening));
        assert_eq!(Route::parse("/__coc_internal/v1/hold"), Some(Route::Hold));
        assert_eq!(
            Route::parse("/__coc_internal/v1/store/notes_index/search"),
            Some(Route::Store { store: "notes_index".into(), op: "search".into() })
        );
        for bad in [
            "/__coc_internal/v2/ping",
            "/__coc_internal/v1/",
            "/__coc_internal/v1/store/x",
            "/__coc_internal/v1/store//op",
            "/__coc_internal/v1/store/x/op/extra",
            "/__coc_internal/v1/store/../op",
            "/api/health",
        ] {
            assert_eq!(Route::parse(bad), None, "{bad}");
        }
    }

    #[test]
    fn codes_have_statuses() {
        assert_eq!(ErrorCode::Unauthenticated.status(), StatusCode::UNAUTHORIZED);
        assert_eq!(ErrorCode::PermissionDenied.status(), StatusCode::FORBIDDEN);
        assert_eq!(ErrorCode::NotFound.as_str(), "not_found");
    }

    #[test]
    fn the_default_registry_is_empty() {
        assert!(Registry::default().is_empty());
        assert_eq!(ping(Value::Null)["protocol"], PROTOCOL_VERSION);
    }
}
