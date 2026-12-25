//! Server streams over a WebSocket (`/ws/rpc`).
//!
//! A browser allows only 6 HTTP/1.1 connections per server, shared by every
//! tab, so the dashboard keeps its long-lived streams on WebSockets. One
//! stream per socket, as coc's `rpc/rpc-websocket.ts` describes it: the client
//! names its call once, `{"method":"coc.v1.EventService/Watch","request":{…}}`,
//! and gets `m<response JSON>` per message, then `e<end JSON>` and a close.
//!
//! This front takes the socket when it answers any stream itself; a call of
//! another method runs on the Node server and is passed on.

use std::future::Future;
use std::sync::Arc;
use std::time::Duration;

use bytes::Bytes;
use futures_util::{SinkExt, StreamExt};
use http_body_util::{BodyExt, Full};
use hyper::body::Incoming;
use hyper::header::{self, HeaderName, HeaderValue};
use hyper::upgrade::Upgraded;
use hyper::{Request, Response, StatusCode};
use hyper_util::rt::TokioIo;
use serde_json::Value;
use tokio_tungstenite::tungstenite::handshake::derive_accept_key;
use tokio_tungstenite::tungstenite::protocol::{
    frame::coding::CloseCode, CloseFrame, Role, WebSocketConfig,
};
use tokio_tungstenite::tungstenite::{Message, Utf8Bytes};
use tokio_tungstenite::WebSocketStream;

use crate::proxy::ProxyBody;
use crate::rpc::{self, Upstream};
use crate::services::{from_phone, Caller, Code, Codec, Registry};
use crate::streams::{self, Item, Items};

const PATH: &str = "/ws/rpc";
/// How long a socket may stay open without naming its call.
const FIRST_MESSAGE_TIMEOUT: Duration = Duration::from_secs(10);
/// A long-lived connection that answered no ping for this long is dropped.
pub const HEARTBEAT: Duration = Duration::from_secs(60);
/// The largest message a client may send: Node's (`ws`) own limit.
const MAX_MESSAGE: usize = 100 * 1024 * 1024;

pub type Socket = WebSocketStream<TokioIo<Upgraded>>;

/// Answers the WebSocket handshakes of one path, once the caller has checked
/// who asks.
pub type SocketHandler = Arc<dyn Fn(Request<Incoming>) -> Response<Full<Bytes>> + Send + Sync>;

/// Answers a WebSocket handshake; `serve` then runs with the open socket.
pub fn open<F>(
    mut req: Request<Incoming>,
    serve: impl FnOnce(Socket) -> F + Send + 'static,
) -> Response<Full<Bytes>>
where
    F: Future<Output = ()> + Send + 'static,
{
    let is = |name: HeaderName, wanted: &str| {
        let given = req.headers().get(name).and_then(|given| given.to_str().ok());
        given.is_some_and(|given| given.eq_ignore_ascii_case(wanted))
    };
    let valid = is(header::UPGRADE, "websocket") && is(header::SEC_WEBSOCKET_VERSION, "13");
    let mut res = Response::new(Full::default());
    let Some(key) = req.headers().get(header::SEC_WEBSOCKET_KEY).filter(|_| valid) else {
        *res.status_mut() = StatusCode::BAD_REQUEST;
        return res;
    };
    let accept = HeaderValue::from_str(&derive_accept_key(key.as_bytes()));
    let upgrade = hyper::upgrade::on(&mut req);
    tokio::spawn(async move {
        if let Ok(upgraded) = upgrade.await {
            let config = WebSocketConfig::default()
                .max_message_size(Some(MAX_MESSAGE))
                .max_frame_size(Some(MAX_MESSAGE));
            let io = TokioIo::new(upgraded);
            serve(WebSocketStream::from_raw_socket(io, Role::Server, Some(config)).await).await;
        }
    });
    *res.status_mut() = StatusCode::SWITCHING_PROTOCOLS;
    let headers = res.headers_mut();
    headers.insert(header::UPGRADE, HeaderValue::from_static("websocket"));
    headers.insert(header::CONNECTION, HeaderValue::from_static("Upgrade"));
    let accept = accept.expect("base64 is a valid header value");
    headers.insert(header::SEC_WEBSOCKET_ACCEPT, accept);
    res
}

/// The message that closes a socket.
pub fn closing(code: u16, reason: &'static str) -> Message {
    Message::Close(Some(CloseFrame { code: code.into(), reason: reason.into() }))
}

/// The value of a handshake's query parameter.
pub fn query(uri: &hyper::Uri, name: &str) -> Option<String> {
    let url = reqwest::Url::parse(&format!("http://coc{uri}")).ok()?;
    let mut pairs = url.query_pairs();
    pairs.find(|(given, _)| given == name).map(|(_, value)| value.into_owned())
}

/// Whether an upgrade request opens a socket this front serves. Node gets
/// every other one, also one it would refuse.
pub fn is_ours(
    local: &Registry,
    req: &Request<Incoming>,
    caller: Caller,
    allowed: &[String],
) -> bool {
    let headers = req.headers();
    let is = |name: HeaderName, wanted: &str| {
        headers
            .get(name)
            .is_some_and(|value| value.as_bytes().eq_ignore_ascii_case(wanted.as_bytes()))
    };
    local.has_streams()
        && req.method() == hyper::Method::GET
        && req.uri().path() == PATH
        && req.uri().query().is_none()
        && caller.may_open_with_origins(headers, allowed)
        && is(header::UPGRADE, "websocket")
        && is(header::SEC_WEBSOCKET_VERSION, "13")
        && headers.contains_key(header::SEC_WEBSOCKET_KEY)
        && !headers.contains_key(header::SEC_WEBSOCKET_PROTOCOL)
}

/// Open the socket and serve its one call.
pub fn accept(local: Registry, node: Upstream, req: Request<Incoming>) -> Response<ProxyBody> {
    let phone = from_phone(req.headers());
    open(req, move |socket| async move { serve(socket, &local, node, phone).await })
        .map(|body| body.map_err(|never| match never {}).boxed())
}

async fn serve(mut socket: Socket, local: &Registry, node: Upstream, from_phone: bool) {
    let first = match tokio::time::timeout(FIRST_MESSAGE_TIMEOUT, message(&mut socket)).await {
        Ok(Some(first)) => first,
        Ok(None) => return,
        Err(_) => return close(&mut socket, CloseCode::Policy, "no call named").await,
    };
    let mut items = match call(&first, local, node, from_phone) {
        Ok(items) => items,
        Err(refusal) => return finish(&mut socket, &refusal).await,
    };
    loop {
        tokio::select! {
            item = items.recv() => match item {
                Some(Item::Message(message)) => {
                    if socket.send(text('m', &message)).await.is_err() {
                        return;
                    }
                }
                Some(Item::End(end)) => return finish(&mut socket, &end).await,
                None => return finish(&mut socket, &streams::broken()).await,
            },
            // Reading also answers pings; a client sends nothing more.
            more = message(&mut socket) => if more.is_none() {
                return;
            },
        }
    }
}

/// The next text or binary message; `None` once the socket is closed.
async fn message(socket: &mut Socket) -> Option<Bytes> {
    loop {
        let message = socket.next().await?.ok()?;
        if message.is_text() || message.is_binary() {
            return Some(message.into_data());
        }
    }
}

/// Start the call that a socket's first message names, or say why not.
fn call(first: &[u8], local: &Registry, node: Upstream, from_phone: bool) -> Result<Items, Bytes> {
    let Ok(call) = serde_json::from_slice::<Value>(first) else {
        return Err(streams::end(Code::InvalidArgument, "the first message must be JSON"));
    };
    let method = call["method"].as_str().unwrap_or_default().trim_start_matches('/');
    let is_path = |c: char| c.is_ascii_alphanumeric() || matches!(c, '.' | '/' | '_');
    if method.is_empty() || !method.chars().all(is_path) {
        let name = if method.is_empty() { "the method" } else { method };
        return Err(streams::end(Code::Unimplemented, &format!("{name} is not served here")));
    }
    let request: Bytes = match &call["request"] {
        Value::Null => Bytes::from_static(b"{}"),
        request => request.to_string().into(),
    };
    Ok(match local.stream(method) {
        Some(handler) => handler(Codec::Json, request),
        None => rpc::server_stream(node, method, Codec::Json, request, from_phone),
    })
}

fn text(kind: char, json: &[u8]) -> Message {
    let mut text = String::with_capacity(1 + json.len());
    text.push(kind);
    text.push_str(&String::from_utf8_lossy(json));
    Message::Text(text.into())
}

async fn finish(socket: &mut Socket, end: &[u8]) {
    if socket.send(text('e', end)).await.is_ok() {
        close(socket, CloseCode::Normal, "").await;
    }
}

async fn close(socket: &mut Socket, code: CloseCode, reason: &'static str) {
    let frame = CloseFrame { code, reason: Utf8Bytes::from_static(reason) };
    if socket.close(Some(frame)).await.is_ok() {
        // Until the client has closed its side too, or a while.
        let closed = async { while let Some(Ok(_)) = socket.next().await {} };
        let _ = tokio::time::timeout(FIRST_MESSAGE_TIMEOUT, closed).await;
    }
}
