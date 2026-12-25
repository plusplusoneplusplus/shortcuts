//! `/remote/<address of another CoC server>/…`: a dashboard opened at another
//! address than this computer's own can't reach the servers known here, so it
//! asks them through this one. Node's `server/servers/remote-proxy.ts`, for a
//! server without Node. The phone gate has judged the request before
//! (`phone_ports`).
//!
//! Only the API of a server on the list is reached, only pages of this server
//! may ask (else the relay would be a way around CORS), and neither the
//! asker's credentials nor the other server's cookies cross it.

use std::sync::{Arc, Mutex};
use std::time::Duration;

use bytes::Bytes;
use coc_native_core::ralph::json::Js;
use coc_native_core::shared_reference::remote_path_units;
use http_body_util::{BodyExt, Empty};
use hyper::body::Incoming;
use hyper::header::{self, HeaderMap, HeaderName, HeaderValue};
use hyper::{Request, Response, StatusCode, Uri};
use hyper_rustls::{HttpsConnector, HttpsConnectorBuilder};
use hyper_util::client::legacy::{connect::HttpConnector, Client};
use hyper_util::rt::{TokioExecutor, TokioIo};
use tokio::time::Instant;

use crate::proxy::{self, drain_refused, local_error, ProxyBody};
use crate::remote_servers::RemoteServers;
use crate::services::{from_phone, PHONE_HEADERS};

pub const PREFIX: &str = "/remote/";

/// All that the other server learns of a request, with who asks: a phone or not.
const PASSED_ON: [&str; 9] = [
    "content-type",
    "accept",
    "connect-protocol-version",
    "connect-timeout-ms",
    "connect-accept-encoding",
    "connect-content-encoding",
    "sec-websocket-key",
    "sec-websocket-version",
    "sec-websocket-protocol",
];
/// What of its answer stays here, besides what belongs to the connection.
const KEPT_BACK: [&str; 3] =
    ["set-cookie", "access-control-allow-origin", "access-control-allow-credentials"];

/// How long the other server may be silent before it answers.
const SILENCE: Duration = Duration::from_secs(120);
/// How often a silent connection is checked, so that an answer from a computer
/// that is gone ends.
const ALIVE: Duration = Duration::from_secs(30);

type Refusal = (StatusCode, &'static str);

#[derive(Clone)]
pub struct RemoteRelay {
    /// The addresses that lead to a server now.
    addresses: Arc<dyn Fn() -> Vec<String> + Send + Sync>,
    client: Client<HttpsConnector<HttpConnector>, ProxyBody>,
}

impl RemoteRelay {
    pub fn new(addresses: impl Fn() -> Vec<String> + Send + Sync + 'static) -> Self {
        let mut tcp = HttpConnector::new();
        tcp.enforce_http(false);
        tcp.set_nodelay(true);
        tcp.set_keepalive(Some(ALIVE));
        tcp.set_keepalive_interval(Some(ALIVE));
        tcp.set_keepalive_retries(Some(3));
        let provider = rustls::crypto::aws_lc_rs::default_provider();
        let connector = HttpsConnectorBuilder::new()
            .with_provider_and_webpki_roots(provider)
            .expect("the provider has the default TLS versions")
            .https_or_http()
            .enable_http1()
            .wrap_connector(tcp);
        let client = Client::builder(TokioExecutor::new())
            .pool_idle_timeout(proxy::POOL_IDLE)
            .build(connector);
        Self { addresses: Arc::new(addresses), client }
    }

    /// The relay to the servers on this list.
    pub fn to(servers: &RemoteServers) -> Self {
        let servers = servers.clone();
        Self::new(move || {
            let address = |server: &Js| match server.prop("effectiveUrl") {
                Js::Str(url) => Some(url),
                _ => None,
            };
            servers.list().iter().filter_map(address).collect()
        })
    }

    /// Asks the server that the path names; `upgrades` for a WebSocket.
    pub(crate) async fn answer(
        &self,
        req: Request<Incoming>,
        upgrades: bool,
    ) -> Response<ProxyBody> {
        let sent = match self.target(req.uri(), req.headers()) {
            Ok(target) => return self.pass_on(target, req, upgrades).await,
            Err(refusal) => refusal,
        };
        drain_refused(req).await;
        refused(sent)
    }

    /// The address to ask, if this request may ask it.
    fn target(&self, uri: &Uri, headers: &HeaderMap) -> Result<Uri, Refusal> {
        const INVALID: Refusal = (StatusCode::BAD_REQUEST, "Invalid remote route");
        let path = uri.path_and_query().map_or("/", |path| path.as_str());
        let units: Vec<u16> = path.encode_utf16().collect();
        let (address, path) = remote_path_units(&units).ok_or(INVALID)?;
        if !own_page(headers) {
            return Err((StatusCode::FORBIDDEN, "Cross-origin remote relay is forbidden"));
        }
        let address = String::from_utf16_lossy(&address);
        if !(self.addresses)().iter().any(|known| known.trim_end_matches('/') == address) {
            let why = "Remote endpoint is not registered or connected";
            return Err((StatusCode::NOT_FOUND, why));
        }
        let target = url::Url::parse(&format!("{address}{}", String::from_utf16_lossy(&path)));
        target.ok().and_then(|target| target.as_str().parse().ok()).ok_or(INVALID)
    }

    async fn pass_on(
        &self,
        target: Uri,
        mut req: Request<Incoming>,
        upgrades: bool,
    ) -> Response<ProxyBody> {
        let asker = upgrades.then(|| hyper::upgrade::on(&mut req));
        let (parts, body) = req.into_parts();
        let last_sent = Arc::new(Mutex::new(Instant::now()));
        let body = if upgrades {
            Empty::<Bytes>::new().map_err(|never| match never {}).boxed()
        } else {
            let last_sent = Arc::clone(&last_sent);
            body.map_frame(move |frame| {
                *last_sent.lock().unwrap_or_else(|e| e.into_inner()) = Instant::now();
                frame
            })
            .boxed()
        };
        let mut ask = Request::new(body);
        *ask.method_mut() = parts.method;
        *ask.uri_mut() = target;
        *ask.headers_mut() = passed_on(&parts.headers, upgrades);
        let asked = self.client.request(ask);
        let silent = async {
            loop {
                let end = *last_sent.lock().unwrap_or_else(|e| e.into_inner()) + SILENCE;
                if end <= Instant::now() {
                    return;
                }
                tokio::time::sleep_until(end).await;
            }
        };
        const UNREACHABLE: Refusal =
            (StatusCode::BAD_GATEWAY, "Remote server could not be reached");
        let answer = tokio::select! {
            answer = asked => answer.map_err(|error| error.to_string()),
            () = silent => Err("it did not answer in time".to_owned()),
        };
        let mut answer = match answer {
            Ok(answer) => answer,
            Err(error) => {
                eprintln!("[coc-server] asking another CoC server for a page failed: {error}");
                return refused(UNREACHABLE);
            }
        };
        let switched = answer.status() == StatusCode::SWITCHING_PROTOCOLS;
        let Some(asker) = asker else {
            if switched {
                return refused((StatusCode::BAD_GATEWAY, "Unexpected remote upgrade"));
            }
            clean_answer(answer.headers_mut());
            return answer.map(BodyExt::boxed);
        };
        if !switched {
            return refused((StatusCode::BAD_GATEWAY, "Remote WebSocket upgrade refused"));
        }
        let other = hyper::upgrade::on(&mut answer);
        let protocol = answer.headers().get(header::UPGRADE).cloned();
        clean_answer(answer.headers_mut());
        proxy::restore_upgrade(answer.headers_mut(), protocol);
        tokio::spawn(async move {
            let (Ok(asker), Ok(other)) = tokio::join!(asker, other) else { return };
            let (mut asker, mut other) = (TokioIo::new(asker), TokioIo::new(other));
            let _ = tokio::io::copy_bidirectional(&mut asker, &mut other).await;
        });
        answer.map(|_| proxy::empty())
    }
}

/// Whether no web page asks, or one that this server served, at whichever
/// address it was opened.
fn own_page(headers: &HeaderMap) -> bool {
    let mut origins = headers.get_all(header::ORIGIN).iter();
    let Some(origin) = origins.next() else { return true };
    let host = headers.get(header::HOST).and_then(|host| host.to_str().ok());
    origins.next().is_none()
        && host.is_some_and(|host| origin.as_bytes() == format!("http://{host}").as_bytes())
}

fn passed_on(asked: &HeaderMap, upgrades: bool) -> HeaderMap {
    let mut headers = HeaderMap::new();
    for name in PASSED_ON.map(HeaderName::from_static) {
        for value in asked.get_all(&name) {
            headers.append(&name, value.clone());
        }
    }
    // The phone's credential stays here; that a phone asks does not.
    if from_phone(asked) {
        headers.insert(PHONE_HEADERS[1], HeaderValue::from_static("1"));
    }
    if upgrades {
        proxy::restore_upgrade(&mut headers, asked.get(header::UPGRADE).cloned());
    }
    headers
}

fn clean_answer(headers: &mut HeaderMap) {
    proxy::strip_hop_by_hop(headers);
    for name in KEPT_BACK {
        headers.remove(name);
    }
}

fn refused((status, message): Refusal) -> Response<ProxyBody> {
    local_error(status, message)
}
