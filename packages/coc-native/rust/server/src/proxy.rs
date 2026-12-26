//! The reverse proxy: every request and WebSocket upgrade on the public port
//! goes to the Node server on its loopback port, bodies streamed both ways,
//! except the calls this front answers itself (`services`). [`app`] is the way a
//! request takes.

use std::convert::Infallible;
use std::net::SocketAddr;
use std::sync::{Arc, OnceLock};
use std::time::Duration;

use auth::pairing::gate::Door;
use axum::body::Body;
use axum::extract::{FromRequest, Request, State};
use axum::middleware::{from_fn_with_state, Next};
use axum::response::{IntoResponse, Response as AxumResponse};
use axum::routing::any;
use axum::Router;
use bytes::Bytes;
use coc_native_core::ralph::json::Js;
use http_body_util::{combinators::BoxBody, BodyExt, Full, LengthLimitError, Limited};
use hyper::body::{Body as _, Incoming};
use hyper::header::{self, HeaderMap, HeaderName, HeaderValue};
use hyper::{Method, Response, StatusCode};
use hyper_util::client::legacy::Client;
use hyper_util::rt::{TokioExecutor, TokioIo, TokioTimer};
use tokio::net::TcpListener;
use tokio::sync::watch;
use tokio_util::sync::CancellationToken;
use tower_service::Service;

use crate::live_config::LiveConfig;
use crate::node_connections::{self, NodeConnector};
use crate::phone_ports::Gate;
use crate::rpc::{with_causes, Upstream};
use crate::services::{Caller, Codec, Route};
use crate::{batch, calls, services, streams, web_pages, websocket};

/// Response body: the upstream's streamed body, or a short local error.
pub type ProxyBody = BoxBody<Bytes, hyper::Error>;

/// How long a body answered locally may take to arrive.
const LOCAL_BODY_TIMEOUT: Duration = Duration::from_secs(30);
/// The bytes a second that a long body may take at most.
const SLOWEST_BODY: u64 = 64 * 1024;

/// Where the upstream is in its start-up.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Readiness {
    Starting,
    /// Serving on this address.
    Ready(SocketAddr),
    Failed,
}

/// How long a request that arrives during start-up waits for the upstream.
pub const READY_WAIT: Duration = Duration::from_secs(60);
/// How long an unused connection is kept for the next request. Node leaves
/// closing them to this side: one it closed itself could hold a request.
pub(crate) const POOL_IDLE: Duration = Duration::from_secs(4);

/// Hop-by-hop headers (RFC 9110 §7.6.1) a proxy never forwards.
const HOP_BY_HOP: [&str; 8] = [
    "connection",
    "keep-alive",
    "proxy-connection",
    "proxy-authenticate",
    "proxy-authorization",
    "te",
    "trailer",
    "transfer-encoding",
];

/// Marks proxied requests as the front's: the Node server believes the
/// `X-Forwarded-For` of a request only when it carries this header with the
/// per-launch secret it was started with (`COC_FRONT_SECRET`).
pub const FRONT_HEADER: &str = "x-coc-front";

struct Shared {
    secret: HeaderValue,
    client: Client<NodeConnector, Body>,
    ready: watch::Receiver<Readiness>,
    local: Arc<OnceLock<services::Registry>>,
    settings: Option<LiveConfig>,
    /// `None` while Node has the phones' ports.
    gate: Option<Gate>,
}

/// Sends requests to the Node server over connections it keeps.
pub(crate) fn node_client<B>() -> Client<NodeConnector, B>
where
    B: hyper::body::Body + Send,
    B::Data: Send,
{
    Client::builder(TokioExecutor::new())
        .pool_timer(TokioTimer::new())
        .pool_idle_timeout(POOL_IDLE)
        .build(NodeConnector)
}

/// Accept connections on `listener` until the task is dropped, proxying each
/// to the upstream `ready` names, marked with `secret` as the front's.
pub async fn serve(listener: TcpListener, secret: HeaderValue, ready: watch::Receiver<Readiness>) {
    serve_with(listener, secret, ready, Arc::default()).await
}

/// [`serve`], answering the Connect methods in `local` here ([`Front::new`]).
pub async fn serve_with(
    listener: TcpListener,
    secret: HeaderValue,
    ready: watch::Receiver<Readiness>,
    local: Arc<OnceLock<services::Registry>>,
) {
    let front = Front::new(secret, ready, local, None);
    front.serve(listener, None, CancellationToken::new(), Duration::ZERO).await
}

/// What answers requests, whichever port they come through: an axum app
/// ([`app`]).
#[derive(Clone)]
pub struct Front {
    app: Router,
    gated: bool,
}

/// Who sent a request, and through which phones' port.
#[derive(Clone, Copy)]
struct Asker {
    caller: Caller,
    door: Option<Door>,
}

/// The Node server's address, in every request that comes once it answers.
#[derive(Clone, Copy)]
struct NodeAt(SocketAddr);

/// The headers that axum adds to an answer of [`rest`] and that are wrong
/// there: the length 0 for a `HEAD` that doesn't say how long the page is, and
/// the methods of the route at that address.
#[derive(Clone)]
struct NotSaid(Vec<HeaderName>);

/// What the front has put into each request.
fn put_in<T: Copy + Send + Sync + 'static>(req: &Request) -> T {
    *req.extensions().get().expect("the front puts it into every request")
}

impl Front {
    /// Answers the Connect methods in `local` here (see `services`) and passes
    /// the rest on. `local` is set before `ready` names the upstream. `gate`
    /// checks the phones, unless Node has their ports.
    pub fn new(
        secret: HeaderValue,
        ready: watch::Receiver<Readiness>,
        local: Arc<OnceLock<services::Registry>>,
        gate: Option<Gate>,
    ) -> Self {
        Self::new_with_settings(secret, ready, local, gate, None)
    }

    /// [`Front::new`] with the live config used for the WebSocket origin list.
    pub fn new_with_settings(
        secret: HeaderValue,
        ready: watch::Receiver<Readiness>,
        local: Arc<OnceLock<services::Registry>>,
        gate: Option<Gate>,
        settings: Option<LiveConfig>,
    ) -> Self {
        let client = node_client();
        let gated = gate.is_some();
        let shared = Arc::new(Shared { secret, client, ready, local, gate, settings });
        Self { app: app(shared), gated }
    }

    /// Accept connections on `listener` until `closed`, or until the task is
    /// dropped. Connections then have `grace` to finish the request they are
    /// at, which is why this is no `axum::serve`: that one waits for them
    /// without end. `door` is the phones' port that this is; `None` for the
    /// public one.
    pub async fn serve(
        self,
        listener: TcpListener,
        door: Option<Door>,
        closed: CancellationToken,
        grace: Duration,
    ) {
        loop {
            let accepted = tokio::select! {
                biased;
                () = closed.cancelled() => return,
                accepted = listener.accept() => accepted,
            };
            let (stream, peer) = match accepted {
                Ok(accepted) => accepted,
                Err(error) => {
                    // EMFILE and friends: back off instead of spinning.
                    eprintln!("[coc-server] accept failed: {error}");
                    tokio::time::sleep(Duration::from_millis(50)).await;
                    continue;
                }
            };
            let _ = stream.set_nodelay(true);
            let app = self.app.clone();
            let asker = Asker { caller: Caller { peer, gated: self.gated }, door };
            let closed = closed.clone();
            tokio::spawn(async move {
                let service = hyper::service::service_fn(move |req: hyper::Request<Incoming>| {
                    let mut req = req.map(Body::new);
                    req.extensions_mut().insert(asker);
                    let answer = app.clone().call(req);
                    async move {
                        let mut res = answer.await?;
                        if let Some(NotSaid(names)) = res.extensions_mut().remove() {
                            for name in names {
                                res.headers_mut().remove(name);
                            }
                        }
                        Ok::<_, Infallible>(res)
                    }
                });
                let connection = hyper::server::conn::http1::Builder::new()
                    .serve_connection(TokioIo::new(stream), service)
                    .with_upgrades();
                tokio::pin!(connection);
                tokio::select! {
                    _ = connection.as_mut() => return,
                    () = closed.cancelled() => {}
                }
                connection.as_mut().graceful_shutdown();
                let _ = tokio::time::timeout(grace, connection).await;
            });
        }
    }
}

/// What every request passes, outermost last: it waits until the server is
/// ready, then a phone's passes the gate, then a route takes it ([`routes`]).
fn app(shared: Arc<Shared>) -> Router {
    let (ready, gate) = (shared.ready.clone(), shared.gate.clone());
    // Known once the server is ready.
    let routed: Arc<OnceLock<Router>> = Arc::default();
    Router::new()
        .fallback(move |req: Request| {
            let mut routes = routed.get_or_init(|| routes(&shared)).clone();
            async move { routes.call(req).await }
        })
        .layer(from_fn_with_state(gate, pass_gate))
        .layer(from_fn_with_state(ready, once_ready))
}

/// The routes this front answers, each a handler of its own; what has none is
/// for [`rest`].
fn routes(shared: &Arc<Shared>) -> Router {
    let for_rest = {
        let shared = Arc::clone(shared);
        move |req: Request| rest(Arc::clone(&shared), req)
    };
    let of_services = shared.local.get().map(services::Registry::routes).unwrap_or_default();
    of_services
        .layer(from_fn_with_state(Arc::clone(shared), only_ours))
        .route("/rpc/{service}/{method}", any(call).with_state(Arc::clone(shared)))
        .method_not_allowed_fallback(for_rest.clone())
        .fallback(for_rest)
}

/// Hold a request until the Node server answers.
async fn once_ready(
    State(ready): State<watch::Receiver<Readiness>>,
    mut req: Request,
    next: Next,
) -> AxumResponse {
    let (message, starting) = match wait_ready(ready).await {
        Readiness::Ready(upstream) => {
            req.extensions_mut().insert(NodeAt(upstream));
            return next.run(req).await;
        }
        Readiness::Starting => ("the CoC server is still starting", true),
        Readiness::Failed => ("the CoC server failed to start", false),
    };
    drain_refused(req).await;
    let mut res = local_error(StatusCode::SERVICE_UNAVAILABLE, message);
    if starting {
        res.headers_mut().insert(header::RETRY_AFTER, HeaderValue::from_static("1"));
    }
    res.into_response()
}

/// Refuse what a phone may not ask, when the gate is here.
async fn pass_gate(State(gate): State<Option<Gate>>, req: Request, next: Next) -> AxumResponse {
    let Asker { caller, door } = put_in(&req);
    let refusal = gate.and_then(|gate| {
        gate.refusal(door, caller.peer, req.uri(), req.headers(), is_upgrade(req.headers()))
    });
    match refusal {
        Some(refusal) => {
            drain_refused(req).await;
            refusal.into_response()
        }
        None => next.run(req).await,
    }
}

/// Leave to Node what it answers although the route is one of ours: requests
/// its own gate checks, upgrades, and `HEAD`, which axum gives to a `GET` route.
async fn only_ours(State(shared): State<Arc<Shared>>, req: Request, next: Next) -> AxumResponse {
    let Asker { caller, .. } = put_in(&req);
    let ours =
        caller.may_ask(req.headers()) && !is_upgrade(req.headers()) && req.method() != Method::HEAD;
    match ours {
        true => next.run(req).await,
        false => rest(shared, req).await,
    }
}

/// A Connect call: a plain one, a stream or a batch of reads. Its handlers
/// know nothing of HTTP (`services::Registry::register_unary`); the ones that
/// Node has go to [`rest`].
async fn call(State(shared): State<Arc<Shared>>, req: Request) -> AxumResponse {
    let Asker { caller, .. } = put_in(&req);
    let Some(local) = shared.local.get().filter(|_| !is_upgrade(req.headers())) else {
        return rest(shared, req).await;
    };
    let (method, uri, headers) = (req.method(), req.uri(), req.headers());
    if let Some(route) = local.route(method, uri, headers, caller) {
        let (handler, codec) = match route {
            Route::Call(handler, codec) => (handler, codec),
            Route::Refused(status) => return refuse_call(status, req).await.into_response(),
        };
        let NodeAt(upstream) = put_in(&req);
        let (parts, body) = req.into_parts();
        let bytes = match read_local(body).await {
            Ok(bytes) => bytes,
            Err(refusal) => return refusal.into_response(),
        };
        let answer = match calls::unary_message(&parts.headers, bytes.clone()).await {
            Ok(message) => handler(codec, message).await,
            Err(refusal) => services::Answer::Error(refusal),
        };
        if answer == services::Answer::Decline {
            let forwarded = forward(&shared, upstream, parts, bytes.into(), caller.peer);
            return forwarded.await.into_response();
        }
        let mut res = services::respond(answer, codec, &parts.headers).await;
        for &(name, value) in services::method_headers(parts.uri.path()) {
            res.headers_mut().insert(name, HeaderValue::from_static(value));
        }
        return res.into_response();
    }
    if let Some(route) = local.route_stream(method, uri, headers, caller) {
        let (handler, codec) = match route {
            Route::Call(handler, codec) => (handler, codec),
            Route::Refused(status) => return refuse_call(status, req).await.into_response(),
        };
        let (parts, body) = req.into_parts();
        let bytes = match read_local(body).await {
            Ok(bytes) => bytes,
            Err(refusal) => return refusal.into_response(),
        };
        let items = match calls::stream_message(&parts.headers, &bytes).await {
            Ok(message) => handler(codec, message),
            Err(refusal) => streams::refused(&refusal),
        };
        return streams::respond(items, codec, &parts.headers).into_response();
    }
    match local.may_split(method, uri, headers, caller) {
        Some(codec) => batch(&shared, local, codec, req).await.into_response(),
        None => rest(shared, req).await,
    }
}

/// A `BatchReads` call, with this front's own reads answered here.
async fn batch(
    shared: &Arc<Shared>,
    local: &services::Registry,
    codec: Codec,
    req: Request,
) -> Response<ProxyBody> {
    let (Asker { caller, .. }, NodeAt(upstream)) = (put_in(&req), put_in(&req));
    let peer = caller.peer;
    let (parts, body) = req.into_parts();
    let bytes = match read_local(body).await {
        Ok(bytes) => bytes,
        Err(refusal) => return refusal,
    };
    let split = match calls::stream_message(&parts.headers, &bytes).await {
        Ok(message) => batch::split(local, &parts.headers, codec, message),
        Err(refusal) => Err(refusal),
    };
    let split = match split {
        Ok(Some(split)) => split,
        Ok(None) => return forward(shared, upstream, parts, bytes.into(), peer).await,
        Err(refusal) => return streams::respond(streams::refused(&refusal), codec, &parts.headers),
    };
    let shared = Arc::clone(shared);
    batch::run(split, parts, move |parts, body| {
        let shared = Arc::clone(&shared);
        async move { forward(&shared, upstream, parts, body.into(), peer).await }
    })
}

/// What has no route of its own yet, and at last the way to Node.
async fn rest(shared: Arc<Shared>, req: Request) -> AxumResponse {
    let head = req.method() == Method::HEAD;
    let mut res = answer_rest(shared, req).await;
    let mut not_said = vec![header::ALLOW];
    if head && res.body().size_hint().exact() == Some(0) {
        not_said.push(header::CONTENT_LENGTH);
    }
    not_said.retain(|name| !res.headers().contains_key(name));
    res.extensions_mut().insert(NotSaid(not_said));
    res
}

async fn answer_rest(shared: Arc<Shared>, req: Request) -> AxumResponse {
    let (Asker { caller, .. }, NodeAt(upstream)) = (put_in(&req), put_in(&req));
    let peer = caller.peer;
    let upgrades = is_upgrade(req.headers());
    let relay = shared.local.get().and_then(|l| l.relay(req.uri(), req.headers(), caller));
    if let Some(relay) = relay {
        return relay.answer(req, upgrades).await.into_response();
    }
    if upgrades {
        let allowed = configured_websocket_origins(shared.settings.as_ref());
        let local = shared.local.get();
        let here = local.and_then(|l| {
            l.socket_with_origins(req.uri(), req.headers(), caller, &allowed).cloned()
        });
        if let Some(accept) = here {
            return accept(req.map(drop)).into_response();
        }
        if let Some(local) = local.filter(|local| websocket::is_ours(local, &req, caller, &allowed))
        {
            let node = Upstream { addr: upstream, secret: shared.secret.clone() };
            return websocket::accept(local.clone(), node, req.map(drop)).into_response();
        }

        return upgrade(&shared, upstream, req, peer).await.into_response();
    }
    let preflight = shared
        .local
        .get()
        .and_then(|local| local.preflight(req.method(), req.uri(), req.headers(), caller));
    if let Some(answer) = preflight {
        drain_refused(req).await;
        return answer.into_response();
    }
    let here = shared
        .local
        .get()
        .and_then(|local| local.http(req.method(), req.uri(), req.headers(), caller));
    if let Some(handler) = here {
        let (parts, body) = req.into_parts();
        let body = match read_local(body).await {
            Ok(body) => body,
            Err(refusal) => return refusal.into_response(),
        };
        let path = parts.uri.path().to_owned();
        let query = parts.uri.query().map(str::to_owned);
        // Only programs may read this one's answers, no web page.
        let for_pages = path != web_pages::MCP;
        let headers = parts.headers.clone();
        let mut res = handler(services::HttpCall { peer, path, query, headers, body }).await;
        if for_pages {
            services::add_http_cors(res.headers_mut(), &parts.headers);
        }
        return res.into_response();
    }
    let (parts, body) = req.into_parts();
    forward(&shared, upstream, parts, body, peer).await.into_response()
}

/// A request's whole body, for a route's handler: at most
/// [`services::MAX_BODY`], or the answer that it is too large or did not arrive.
pub struct Whole(pub Bytes);

impl<S: Send + Sync> FromRequest<S> for Whole {
    type Rejection = Response<ProxyBody>;

    async fn from_request(req: Request, _: &S) -> Result<Self, Self::Rejection> {
        read_local(req.into_body()).await.map(Whole)
    }
}

/// Answer a request that is no call of the method it names.
async fn refuse_call(status: StatusCode, req: Request) -> Response<ProxyBody> {
    let headers = req.headers().clone();
    drain_refused(req).await;
    services::refuse(status, &headers)
}

/// The body of a call that may be answered here, or the answer when it is too
/// large or did not arrive whole. One that declares a long body (a recording)
/// gets more time.
async fn read_local(body: Body) -> Result<Bytes, Response<ProxyBody>> {
    let limit = services::MAX_BODY;
    let length = body.size_hint().upper().unwrap_or(limit).min(limit);
    let timeout = LOCAL_BODY_TIMEOUT + Duration::from_secs(length / SLOWEST_BODY);
    match tokio::time::timeout(timeout, Limited::new(body, limit as usize).collect()).await {
        Ok(Ok(collected)) => Ok(collected.to_bytes()),
        Ok(Err(error)) if error.is::<LengthLimitError>() => {
            Err(local_error(StatusCode::PAYLOAD_TOO_LARGE, "the request body is too large"))
        }
        _ => Err(local_error(StatusCode::BAD_REQUEST, "the request body did not arrive")),
    }
}

fn full(bytes: Bytes) -> ProxyBody {
    Full::new(bytes).map_err(|never: Infallible| match never {}).boxed()
}

/// Read and drop the body of a request answered here without Node, up to
/// 64 KiB. Closing a socket with unread bytes in it resets the connection on
/// macOS, and the client then loses the answer.
pub(crate) async fn drain_refused(req: Request) {
    const LIMIT: usize = 64 * 1024;
    let declared = req
        .headers()
        .get(header::CONTENT_LENGTH)
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.parse::<u64>().ok());
    if declared.is_some_and(|length| length > LIMIT as u64) {
        return;
    }
    let body = Limited::new(req.into_body(), LIMIT).collect();
    let _ = tokio::time::timeout(Duration::from_secs(2), body).await;
}

/// Send one request on to the Node server and pass its answer back.
async fn forward(
    shared: &Shared,
    upstream: SocketAddr,
    mut parts: hyper::http::request::Parts,
    body: Body,
    peer: SocketAddr,
) -> Response<ProxyBody> {
    let original_host = parts.headers.get(header::HOST).cloned();
    strip_hop_by_hop(&mut parts.headers);
    add_forwarded(&mut parts.headers, peer, original_host, &shared.secret);
    parts.uri = match upstream_uri(upstream, &parts.uri) {
        Ok(uri) => uri,
        Err(_) => return local_error(StatusCode::BAD_REQUEST, "invalid request target"),
    };
    match shared.client.request(Request::from_parts(parts, body)).await {
        Ok(res) => {
            let (mut parts, body) = res.into_parts();
            strip_hop_by_hop(&mut parts.headers);
            Response::from_parts(parts, body.boxed())
        }
        Err(error) => {
            eprintln!("[coc-server] upstream request failed: {}", with_causes(&error));
            local_error(StatusCode::BAD_GATEWAY, "the CoC server is not reachable")
        }
    }
}

/// A WebSocket (or any HTTP/1.1 Upgrade) request: its own upstream connection,
/// the upstream's answer passed back, and on `101` the two upgraded streams
/// copied into each other until either side closes.
async fn upgrade(
    shared: &Shared,
    upstream: SocketAddr,
    mut req: Request,
    peer: SocketAddr,
) -> Response<ProxyBody> {
    let downstream_upgrade = hyper::upgrade::on(&mut req);
    let (mut parts, _body) = req.into_parts();
    let protocol = parts.headers.get(header::UPGRADE).cloned();
    let original_host = parts.headers.get(header::HOST).cloned();
    strip_hop_by_hop(&mut parts.headers);
    add_forwarded(&mut parts.headers, peer, original_host, &shared.secret);
    restore_upgrade(&mut parts.headers, protocol);
    parts.uri = match parts.uri.path_and_query() {
        Some(pq) => pq.as_str().parse().unwrap_or_else(|_| hyper::Uri::from_static("/")),
        None => hyper::Uri::from_static("/"),
    };
    let request = hyper::Request::from_parts(parts, http_body_util::Empty::<Bytes>::new());

    let stream = match node_connections::connect(upstream).await {
        Ok(stream) => stream,
        Err(error) => {
            eprintln!("[coc-server] upstream connect failed: {error}");
            return local_error(StatusCode::BAD_GATEWAY, "the CoC server is not reachable");
        }
    };
    let (mut sender, conn) = match hyper::client::conn::http1::handshake(stream).await {
        Ok(pair) => pair,
        Err(_) => return local_error(StatusCode::BAD_GATEWAY, "the CoC server is not reachable"),
    };
    tokio::spawn(conn.with_upgrades());
    let mut res = match sender.send_request(request).await {
        Ok(res) => res,
        Err(error) => {
            eprintln!("[coc-server] upstream upgrade failed: {}", with_causes(&error));
            return local_error(StatusCode::BAD_GATEWAY, "the CoC server is not reachable");
        }
    };
    if res.status() != StatusCode::SWITCHING_PROTOCOLS {
        let (mut parts, body) = res.into_parts();
        strip_hop_by_hop(&mut parts.headers);
        return Response::from_parts(parts, body.boxed());
    }
    let upstream_upgrade = hyper::upgrade::on(&mut res);
    let (mut parts, _) = res.into_parts();
    let protocol = parts.headers.get(header::UPGRADE).cloned();
    strip_hop_by_hop(&mut parts.headers);
    restore_upgrade(&mut parts.headers, protocol);
    tokio::spawn(async move {
        let (Ok(down), Ok(up)) = tokio::join!(downstream_upgrade, upstream_upgrade) else {
            return;
        };
        let _ = tokio::io::copy_bidirectional(&mut TokioIo::new(down), &mut TokioIo::new(up)).await;
    });
    Response::from_parts(parts, empty())
}

async fn wait_ready(mut ready: watch::Receiver<Readiness>) -> Readiness {
    let state =
        tokio::time::timeout(READY_WAIT, ready.wait_for(|s| *s != Readiness::Starting)).await;
    match state {
        Ok(Ok(state)) => *state,
        Ok(Err(_)) => Readiness::Failed,
        Err(_) => Readiness::Starting,
    }
}

pub(crate) fn is_upgrade(headers: &HeaderMap) -> bool {
    headers.contains_key(header::UPGRADE)
        && headers.get_all(header::CONNECTION).iter().any(|value| {
            value.to_str().is_ok_and(|v| {
                v.split(',').any(|token| token.trim().eq_ignore_ascii_case("upgrade"))
            })
        })
}

/// Drop hop-by-hop headers, including any the `Connection` header names.
/// `Upgrade` is one too; the upgrade path puts it back. What marks a phone's
/// request stays: Node allows more to a request without it.
pub fn strip_hop_by_hop(headers: &mut HeaderMap) {
    let named: Vec<HeaderName> = headers
        .get_all(header::CONNECTION)
        .iter()
        .filter_map(|value| value.to_str().ok())
        .flat_map(|value| value.split(','))
        .filter_map(|token| HeaderName::from_bytes(token.trim().as_bytes()).ok())
        .filter(|name| !services::PHONE_HEADERS.contains(&name.as_str()))
        .collect();
    for name in named {
        headers.remove(name);
    }
    for name in HOP_BY_HOP {
        headers.remove(name);
    }
    headers.remove(header::UPGRADE);
}

pub(crate) fn restore_upgrade(headers: &mut HeaderMap, protocol: Option<HeaderValue>) {
    if let Some(protocol) = protocol {
        headers.insert(header::CONNECTION, HeaderValue::from_static("upgrade"));
        headers.insert(header::UPGRADE, protocol);
    }
}

/// Keep the client's `Host` (the Node server compares `Origin` with it and
/// builds URLs from it) and say who asked: `X-Forwarded-For` gains the peer,
/// `X-Forwarded-Proto` and `X-Forwarded-Host` describe this hop, and
/// `X-Coc-Front` carries `secret` so the Node server believes that peer. Any
/// `X-Coc-Front` the client sent is dropped first.
pub fn add_forwarded(
    headers: &mut HeaderMap,
    peer: SocketAddr,
    host: Option<HeaderValue>,
    secret: &HeaderValue,
) {
    headers.remove(FRONT_HEADER);
    headers.insert(FRONT_HEADER, secret.clone());
    let peer_ip = peer.ip().to_string();
    let forwarded_for = match headers.get("x-forwarded-for").and_then(|v| v.to_str().ok()) {
        Some(previous) if !previous.trim().is_empty() => format!("{previous}, {peer_ip}"),
        _ => peer_ip,
    };
    if let Ok(value) = HeaderValue::from_str(&forwarded_for) {
        headers.insert("x-forwarded-for", value);
    }
    headers.insert("x-forwarded-proto", HeaderValue::from_static("http"));
    match host {
        Some(host) => {
            headers.insert("x-forwarded-host", host);
        }
        None => {
            headers.remove("x-forwarded-host");
        }
    }
}

/// A fresh 256-bit secret, hex-encoded (a valid header value and env value).
pub fn new_secret() -> Result<String, getrandom::Error> {
    let mut bytes = [0u8; 32];
    getrandom::getrandom(&mut bytes)?;
    Ok(bytes.iter().map(|b| format!("{b:02x}")).collect())
}

fn upstream_uri(upstream: SocketAddr, uri: &hyper::Uri) -> Result<hyper::Uri, hyper::http::Error> {
    let path = uri.path_and_query().map_or("/", |pq| pq.as_str());
    hyper::Uri::builder()
        .scheme("http")
        .authority(upstream.to_string())
        .path_and_query(path)
        .build()
}

pub fn empty() -> ProxyBody {
    Full::new(Bytes::new()).map_err(|never: Infallible| match never {}).boxed()
}

pub fn text(body: &'static str) -> ProxyBody {
    full(Bytes::from_static(body.as_bytes()))
}

pub(crate) fn local_error(status: StatusCode, message: &str) -> Response<ProxyBody> {
    let body = format!("{{\"error\":\"{message}\"}}");
    let mut res = Response::new(Full::new(Bytes::from(body)).map_err(|n| match n {}).boxed());
    *res.status_mut() = status;
    res.headers_mut().insert(header::CONTENT_TYPE, HeaderValue::from_static("application/json"));
    res
}

fn configured_websocket_origins(settings: Option<&LiveConfig>) -> Vec<String> {
    let Some(snapshot) = settings.and_then(LiveConfig::snapshot) else { return Vec::new() };
    match snapshot.config.prop("serve").prop("webSocketOrigins") {
        Js::Arr(origins) => origins
            .into_iter()
            .filter_map(|origin| match origin {
                Js::Str(origin) => Some(origin),
                _ => None,
            })
            .collect(),
        _ => Vec::new(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn strips_hop_by_hop_and_connection_named_headers() {
        let mut headers = HeaderMap::new();
        headers.insert(header::CONNECTION, HeaderValue::from_static("keep-alive, x-private"));
        headers.insert("keep-alive", HeaderValue::from_static("timeout=5"));
        headers.insert("x-private", HeaderValue::from_static("1"));
        headers.insert(header::TRANSFER_ENCODING, HeaderValue::from_static("chunked"));
        headers.insert(header::CONTENT_TYPE, HeaderValue::from_static("text/plain"));
        strip_hop_by_hop(&mut headers);
        assert_eq!(headers.len(), 1);
        assert!(headers.contains_key(header::CONTENT_TYPE));
    }

    #[test]
    fn appends_the_peer_to_x_forwarded_for() {
        let mut headers = HeaderMap::new();
        headers.insert("x-forwarded-for", HeaderValue::from_static("10.0.0.1"));
        headers.insert("x-forwarded-host", HeaderValue::from_static("spoofed"));
        headers.append(FRONT_HEADER, HeaderValue::from_static("client-guess-1"));
        headers.append(FRONT_HEADER, HeaderValue::from_static("client-guess-2"));
        let secret = HeaderValue::from_static("s3cret");
        add_forwarded(&mut headers, "192.168.1.7:5000".parse().unwrap(), None, &secret);
        assert_eq!(headers["x-forwarded-for"], "10.0.0.1, 192.168.1.7");
        assert_eq!(headers["x-forwarded-proto"], "http");
        assert!(!headers.contains_key("x-forwarded-host"));
        let front: Vec<_> = headers.get_all(FRONT_HEADER).iter().collect();
        assert_eq!(front, vec![&secret], "only the front's own secret is forwarded");
    }

    #[test]
    fn secrets_are_random_hex() {
        let a = new_secret().unwrap();
        let b = new_secret().unwrap();
        assert_eq!(a.len(), 64);
        assert!(a.chars().all(|c| c.is_ascii_hexdigit()));
        assert_ne!(a, b);
        assert!(HeaderValue::from_str(&a).is_ok());
    }

    #[test]
    fn detects_upgrade_requests() {
        let mut headers = HeaderMap::new();
        headers.insert(header::UPGRADE, HeaderValue::from_static("websocket"));
        assert!(!is_upgrade(&headers));
        headers.insert(header::CONNECTION, HeaderValue::from_static("keep-alive, Upgrade"));
        assert!(is_upgrade(&headers));
    }
}
