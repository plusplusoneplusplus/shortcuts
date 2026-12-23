//! Connect RPCs this front answers itself instead of proxying them to Node.
//!
//! A service moves per switch: `COC_SERVICE_OWNER_<SERVICE>=node|server`
//! (`coc_base::service_owner`), read once at start; every service is `node`
//! by default. For a `server` service the [`Registry`] holds the methods that
//! have a Rust handler, keyed by their Connect path
//! (`coc.v1.SettingService/CheckClaudeProxy`); every other method, and every
//! method of a `node` service, is proxied as before.
//!
//! Only plain unary Connect calls are answered here: `POST /rpc/<method>`,
//! `application/json` or `application/proto`, uncompressed, with a
//! `Content-Length` of at most [`MAX_BODY`]. Anything else (streams,
//! `BatchReads`, which fans out inside Node, compressed bodies, odd content
//! types) goes to Node, which answers exactly as before. So do requests from
//! a peer that is not loopback or with an `Origin` that is not plainly a
//! loopback one: Node's phone gate and CORS rules decide those. A handler may
//! also decline a request it would not answer byte for byte like Node (a body
//! Node's decoder words its own error for); the buffered request is then
//! proxied.
//!
//! Answers follow connect-node's: the response in the request's codec, or a
//! JSON `{"code","message"}` error with the Connect HTTP status, plus the
//! CORS headers coc's `rpc-handler.ts` adds.

use std::collections::HashMap;
use std::future::Future;
use std::net::{IpAddr, SocketAddr};
use std::pin::Pin;
use std::sync::Arc;

use bytes::Bytes;
use coc_api::Message;
use coc_base::service_owner::ServiceOwners;
use coc_base::store_owner::StoreOwner;
use http_body_util::{BodyExt, Full};
use hyper::header::{self, HeaderMap, HeaderValue};
use hyper::{Method, Response, StatusCode};
use serde_json::{Map, Value};

use crate::proxy::ProxyBody;

pub mod setting_service;

/// The path prefix the Node server mounts its Connect services under.
pub const RPC_PREFIX: &str = "/rpc/";
/// Largest request body answered here; larger ones go to Node unread.
pub const MAX_BODY: u64 = 64 * 1024;

/// The services that have Rust handlers, by proto name. A service needs an
/// entry here (and in [`Registry::for_owners`]) before
/// `COC_SERVICE_OWNER_<SERVICE>=server` is accepted.
pub const SERVED: &[&str] = &[setting_service::SERVICE];

/// The request's (and so the answer's) encoding.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Codec {
    Json,
    Proto,
}

impl Codec {
    /// The codec of a unary Connect `Content-Type`, or `None` for anything
    /// connect-node would treat otherwise (streams, other types).
    pub fn of(content_type: &str) -> Option<Codec> {
        let mut parts = content_type.split(';');
        let media = parts.next().unwrap_or("").trim().to_ascii_lowercase();
        let params: Vec<String> =
            parts.map(|p| p.trim().to_ascii_lowercase().replace(' ', "")).collect();
        match media.as_str() {
            "application/json" if params.is_empty() || params == ["charset=utf-8"] => {
                Some(Codec::Json)
            }
            "application/proto" if params.is_empty() => Some(Codec::Proto),
            _ => None,
        }
    }

    fn content_type(self) -> &'static str {
        match self {
            Codec::Json => "application/json",
            Codec::Proto => "application/proto",
        }
    }
}

/// Connect error codes, with their HTTP statuses.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Code {
    InvalidArgument,
    FailedPrecondition,
    Unavailable,
    Internal,
}

impl Code {
    pub fn as_str(self) -> &'static str {
        match self {
            Code::InvalidArgument => "invalid_argument",
            Code::FailedPrecondition => "failed_precondition",
            Code::Unavailable => "unavailable",
            Code::Internal => "internal",
        }
    }

    pub fn status(self) -> StatusCode {
        match self {
            Code::InvalidArgument | Code::FailedPrecondition => StatusCode::BAD_REQUEST,
            Code::Unavailable => StatusCode::SERVICE_UNAVAILABLE,
            Code::Internal => StatusCode::INTERNAL_SERVER_ERROR,
        }
    }
}

/// A Connect error a handler answers with.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ConnectError {
    pub code: Code,
    pub message: String,
}

impl ConnectError {
    pub fn new(code: Code, message: impl Into<String>) -> Self {
        Self { code, message: message.into() }
    }
}

/// What a handler made of a request.
#[derive(Debug, PartialEq, Eq)]
pub enum Answer {
    /// The encoded response message.
    Message(Bytes),
    Error(ConnectError),
    /// Not answered here: proxy the request to Node.
    Decline,
}

type AnswerFuture = Pin<Box<dyn Future<Output = Answer> + Send>>;
/// A method: the request body in its codec in, the answer out.
pub type Handler = Arc<dyn Fn(Codec, Bytes) -> AnswerFuture + Send + Sync>;

/// How a method's messages read and write as Connect JSON. `coc-api` has no
/// JSON mapping, so each method says it; `decode` answers `None` for any body
/// it would not read exactly like connect-es, and the request goes to Node.
pub struct JsonCodec<Req, Res> {
    pub decode: fn(&Value) -> Option<Req>,
    pub encode: fn(&Res) -> Value,
}

/// The methods this front answers, by Connect path without the `/rpc/`
/// prefix.
#[derive(Clone, Default)]
pub struct Registry {
    methods: HashMap<String, Handler>,
}

impl Registry {
    /// The handlers of every service `owners` gives to `server`.
    pub fn for_owners(owners: &ServiceOwners) -> Self {
        let mut registry = Self::default();
        if owners.owner(setting_service::SERVICE) == StoreOwner::Server {
            setting_service::register(&mut registry);
        }
        registry
    }

    /// Serve the unary method at `path` (`coc.v1.Service/Method`).
    pub fn register_unary<Req, Res, F, Fut>(
        &mut self,
        path: &str,
        json: JsonCodec<Req, Res>,
        handler: F,
    ) where
        Req: Message + Default + Send + 'static,
        Res: Message + Send + 'static,
        F: Fn(Req) -> Fut + Send + Sync + 'static,
        Fut: Future<Output = Result<Res, ConnectError>> + Send + 'static,
    {
        let handler = Arc::new(handler);
        let json = Arc::new(json);
        let method: Handler = Arc::new(move |codec, body| {
            let handler = Arc::clone(&handler);
            let json = Arc::clone(&json);
            Box::pin(async move {
                let request = match codec {
                    Codec::Proto => Req::decode(body).ok(),
                    Codec::Json => {
                        serde_json::from_slice::<Value>(&body).ok().and_then(|v| (json.decode)(&v))
                    }
                };
                let Some(request) = request else { return Answer::Decline };
                match handler(request).await {
                    Ok(response) => Answer::Message(match codec {
                        Codec::Proto => Bytes::from(response.encode_to_vec()),
                        Codec::Json => Bytes::from((json.encode)(&response).to_string()),
                    }),
                    Err(error) => Answer::Error(error),
                }
            })
        });
        self.methods.insert(path.to_owned(), method);
    }

    pub fn is_empty(&self) -> bool {
        self.methods.is_empty()
    }

    /// The registered paths, sorted.
    pub fn methods(&self) -> Vec<&str> {
        let mut methods: Vec<&str> = self.methods.keys().map(String::as_str).collect();
        methods.sort_unstable();
        methods
    }

    /// The handler and codec for a request this front answers itself, or
    /// `None` to proxy it.
    pub fn route(
        &self,
        method: &Method,
        uri: &hyper::Uri,
        headers: &HeaderMap,
        peer: SocketAddr,
    ) -> Option<(Handler, Codec)> {
        if self.methods.is_empty() || method != Method::POST || uri.query().is_some() {
            return None;
        }
        let handler = self.methods.get(uri.path().strip_prefix(RPC_PREFIX)?)?;
        if !is_loopback(peer.ip()) {
            return None;
        }
        let text = |name: header::HeaderName| -> Option<Option<&str>> {
            let mut values = headers.get_all(name).iter();
            match (values.next(), values.next()) {
                (None, _) => Some(None),
                (Some(value), None) => value.to_str().ok().map(Some),
                _ => None,
            }
        };
        let codec = Codec::of(text(header::CONTENT_TYPE)??)?;
        let length: u64 = text(header::CONTENT_LENGTH)??.trim().parse().ok()?;
        if length > MAX_BODY || headers.contains_key(header::TRANSFER_ENCODING) {
            return None;
        }
        let identity =
            |v: Option<&str>| v.is_none_or(|v| v.trim().eq_ignore_ascii_case("identity"));
        if !identity(text(header::CONTENT_ENCODING)?)
            || !identity(text(header::HeaderName::from_static("connect-content-encoding"))?)
        {
            return None;
        }
        if let Some(origin) = text(header::ORIGIN)? {
            if !is_plain_loopback_origin(origin) {
                return None;
            }
        }
        Some((Arc::clone(handler), codec))
    }
}

/// 127.0.0.0/8, ::1, or either mapped into IPv6.
fn is_loopback(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => v4.is_loopback(),
        IpAddr::V6(v6) => {
            v6.is_loopback() || v6.to_ipv4_mapped().is_some_and(|v4| v4.is_loopback())
        }
    }
}

/// `http(s)://` + `localhost`, `127.0.0.1` or `[::1]` + an optional port and
/// nothing else. coc's `isLoopbackOrigin` accepts more spellings (it parses
/// with WHATWG `URL`); those go to Node, so this front never reflects an
/// origin Node would not.
pub fn is_plain_loopback_origin(origin: &str) -> bool {
    let Some(rest) = origin.strip_prefix("http://").or_else(|| origin.strip_prefix("https://"))
    else {
        return false;
    };
    ["localhost", "127.0.0.1", "[::1]"].iter().any(|host| {
        rest.strip_prefix(host).is_some_and(|port| {
            port.is_empty()
                || port.strip_prefix(':').is_some_and(|digits| {
                    (1..=5).contains(&digits.len()) && digits.bytes().all(|b| b.is_ascii_digit())
                })
        })
    })
}

/// The response for an answered call, with the headers connect-node and coc's
/// CORS policy (`shared/cors.ts`, `rpc/rpc-handler.ts`) put on it.
pub fn respond(answer: Answer, codec: Codec, origin: Option<&HeaderValue>) -> Response<ProxyBody> {
    let (status, content_type, body) = match answer {
        Answer::Message(bytes) => (StatusCode::OK, codec.content_type(), bytes),
        Answer::Error(error) => {
            let mut body = Map::new();
            body.insert("code".into(), Value::from(error.code.as_str()));
            body.insert("message".into(), Value::from(error.message));
            (error.code.status(), "application/json", Bytes::from(Value::Object(body).to_string()))
        }
        Answer::Decline => unreachable!("a declined call is proxied"),
    };
    let mut res = Response::new(Full::new(body).map_err(|never| match never {}).boxed());
    *res.status_mut() = status;
    let headers = res.headers_mut();
    if let Some(origin) = origin {
        headers.insert(header::ACCESS_CONTROL_ALLOW_ORIGIN, origin.clone());
        headers.insert(header::VARY, HeaderValue::from_static("Origin"));
        headers.insert(header::ACCESS_CONTROL_ALLOW_CREDENTIALS, HeaderValue::from_static("true"));
    }
    headers.insert(
        header::ACCESS_CONTROL_ALLOW_METHODS,
        HeaderValue::from_static("GET, POST, PUT, PATCH, DELETE, OPTIONS"),
    );
    headers.insert(
        header::ACCESS_CONTROL_ALLOW_HEADERS,
        HeaderValue::from_static(
            "Authorization, Content-Type, Connect-Protocol-Version, Connect-Timeout-Ms, \
             Connect-Accept-Encoding, Connect-Content-Encoding",
        ),
    );
    headers.insert(header::CONTENT_TYPE, HeaderValue::from_static(content_type));
    res
}

/// A JSON request body as connect-es reads a message: an object whose keys
/// are a field's JSON name or proto name. Answers the one value given for
/// the field (`null` when absent), or `None` when the body is not an object or
/// names the field twice.
pub fn json_field<'a>(body: &'a Value, json_name: &str, proto_name: &str) -> Option<&'a Value> {
    let object = body.as_object()?;
    match (object.get(json_name), object.get(proto_name)) {
        (Some(_), Some(_)) if json_name != proto_name => None,
        (Some(value), _) | (None, Some(value)) => Some(value),
        (None, None) => Some(&Value::Null),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_unary_connect_content_types() {
        assert_eq!(Codec::of("application/json"), Some(Codec::Json));
        assert_eq!(Codec::of("Application/JSON; charset=UTF-8"), Some(Codec::Json));
        assert_eq!(Codec::of("application/proto"), Some(Codec::Proto));
        assert_eq!(Codec::of("application/connect+json"), None);
        assert_eq!(Codec::of("application/connect+proto"), None);
        assert_eq!(Codec::of("application/json; charset=latin1"), None);
        assert_eq!(Codec::of("application/grpc"), None);
        assert_eq!(Codec::of("text/plain"), None);
    }

    #[test]
    fn plain_loopback_origins_only() {
        for origin in [
            "http://localhost",
            "http://localhost:4000",
            "https://127.0.0.1:1",
            "http://[::1]:5173",
        ] {
            assert!(is_plain_loopback_origin(origin), "{origin}");
        }
        for origin in [
            "null",
            "http://localhost.evil.com",
            "http://localhost:",
            "http://localhost:123456",
            "http://localhost/",
            "http://LOCALHOST",
            "http://127.1",
            "http://192.168.1.10:4000",
            "file://localhost",
        ] {
            assert!(!is_plain_loopback_origin(origin), "{origin}");
        }
    }

    #[test]
    fn loopback_peers() {
        assert!(is_loopback("127.0.0.1".parse().unwrap()));
        assert!(is_loopback("127.3.2.1".parse().unwrap()));
        assert!(is_loopback("::1".parse().unwrap()));
        assert!(is_loopback("::ffff:127.0.0.1".parse().unwrap()));
        assert!(!is_loopback("100.64.0.1".parse().unwrap()));
        assert!(!is_loopback("::ffff:10.0.0.1".parse().unwrap()));
    }

    #[test]
    fn json_fields_by_either_name() {
        let v: Value = serde_json::from_str(r#"{"baseUrl":"a","other":1}"#).unwrap();
        assert_eq!(json_field(&v, "baseUrl", "base_url"), Some(&Value::from("a")));
        let v: Value = serde_json::from_str(r#"{"base_url":"b"}"#).unwrap();
        assert_eq!(json_field(&v, "baseUrl", "base_url"), Some(&Value::from("b")));
        let v: Value = serde_json::from_str(r#"{}"#).unwrap();
        assert_eq!(json_field(&v, "baseUrl", "base_url"), Some(&Value::Null));
        let v: Value = serde_json::from_str(r#"{"baseUrl":"a","base_url":"b"}"#).unwrap();
        assert_eq!(json_field(&v, "baseUrl", "base_url"), None);
        assert_eq!(json_field(&Value::from(1), "baseUrl", "base_url"), None);
    }

    #[test]
    fn routes_only_plain_unary_calls_from_loopback() {
        let owners = ServiceOwners::from_vars(
            SERVED,
            [("COC_SERVICE_OWNER_SETTING_SERVICE".to_owned(), "server".to_owned())],
        )
        .unwrap();
        let registry = Registry::for_owners(&owners);
        assert_eq!(registry.methods(), [setting_service::CHECK_CLAUDE_PROXY]);
        let uri: hyper::Uri = "/rpc/coc.v1.SettingService/CheckClaudeProxy".parse().unwrap();
        let mut headers = HeaderMap::new();
        headers.insert(header::CONTENT_TYPE, HeaderValue::from_static("application/json"));
        headers.insert(header::CONTENT_LENGTH, HeaderValue::from_static("2"));
        let local: SocketAddr = "127.0.0.1:5000".parse().unwrap();
        let route = |method: &Method, uri: &hyper::Uri, headers: &HeaderMap, peer| {
            registry.route(method, uri, headers, peer).map(|(_, codec)| codec)
        };
        assert_eq!(route(&Method::POST, &uri, &headers, local), Some(Codec::Json));
        assert_eq!(
            route(&Method::POST, &uri, &headers, "[::1]:5000".parse().unwrap()),
            Some(Codec::Json)
        );
        // A LAN or tailnet peer goes through Node's phone gate.
        assert_eq!(route(&Method::POST, &uri, &headers, "100.100.1.2:5000".parse().unwrap()), None);
        assert_eq!(route(&Method::POST, &uri, &headers, "192.168.1.7:5000".parse().unwrap()), None);
        assert_eq!(route(&Method::GET, &uri, &headers, local), None);
        let other: hyper::Uri = "/rpc/coc.v1.SettingService/GetSettings".parse().unwrap();
        assert_eq!(route(&Method::POST, &other, &headers, local), None);
        let remote: hyper::Uri =
            "/remote/x/rpc/coc.v1.SettingService/CheckClaudeProxy".parse().unwrap();
        assert_eq!(route(&Method::POST, &remote, &headers, local), None);
        let mut chunked = headers.clone();
        chunked.remove(header::CONTENT_LENGTH);
        assert_eq!(route(&Method::POST, &uri, &chunked, local), None);
        let mut twice = headers.clone();
        twice.append(header::CONTENT_TYPE, HeaderValue::from_static("application/json"));
        assert_eq!(route(&Method::POST, &uri, &twice, local), None);
        let mut identity = headers.clone();
        identity.insert("connect-content-encoding", HeaderValue::from_static("identity"));
        assert_eq!(route(&Method::POST, &uri, &identity, local), Some(Codec::Json));
        // Nothing is answered here with the default owners.
        let default = Registry::for_owners(&ServiceOwners::default());
        assert!(default.is_empty());
        assert!(default.route(&Method::POST, &uri, &headers, local).is_none());
    }

    #[test]
    fn errors_are_connect_json() {
        let res = respond(
            Answer::Error(ConnectError::new(Code::Unavailable, "down")),
            Codec::Proto,
            Some(&HeaderValue::from_static("http://localhost:4000")),
        );
        assert_eq!(res.status(), StatusCode::SERVICE_UNAVAILABLE);
        assert_eq!(res.headers()[header::CONTENT_TYPE], "application/json");
        assert_eq!(res.headers()[header::ACCESS_CONTROL_ALLOW_ORIGIN], "http://localhost:4000");
        assert_eq!(res.headers()[header::VARY], "Origin");
        assert_eq!(res.headers()[header::ACCESS_CONTROL_ALLOW_CREDENTIALS], "true");
        let res = respond(Answer::Message(Bytes::new()), Codec::Proto, None);
        assert_eq!(res.status(), StatusCode::OK);
        assert_eq!(res.headers()[header::CONTENT_TYPE], "application/proto");
        assert!(!res.headers().contains_key(header::ACCESS_CONTROL_ALLOW_ORIGIN));
    }
}
