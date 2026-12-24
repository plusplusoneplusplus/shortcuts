//! A stand-in for Microsoft sign-in and OneDrive.
//!
//! It speaks the parts CoC uses of Microsoft's sign-in (`login`), of Graph
//! (`graph`), and has the pages a person sees: where a sign-in code is typed,
//! and what a shared link shows (`pages`). There is one personal and one work
//! account. Everything is in memory, and it only listens on this computer.
//!
//! It holds CoC to what Microsoft asks: a token has the scopes that were
//! granted, ends, and is renewed with a refresh token that works once.

use std::collections::HashMap;
use std::convert::Infallible;
use std::sync::Arc;
use std::time::{Duration, Instant};

use aws_lc_rs::rsa::{KeyPair, KeySize};
use bytes::Bytes;
use http_body_util::{BodyExt, Full};
use hyper::{header, Method, Request, Response, StatusCode};
use hyper_util::rt::TokioIo;
use parking_lot::{Mutex, MutexGuard};
use serde_json::Value;

mod graph;
mod login;
mod pages;

/// Holds the mock's address, for a CoC server that should use it.
pub const ENV: &str = "COC_ONEDRIVE_MOCK_URL";
const TOKEN_LIFE: Duration = Duration::from_secs(3600);

#[derive(Debug, PartialEq, Eq)]
pub struct Person {
    pub key: &'static str,
    pub object_id: &'static str,
    pub tenant: &'static str,
    pub login: &'static str,
    pub name: &'static str,
    /// Graph's `driveType`.
    pub drive_type: &'static str,
}

/// All personal accounts are of this tenant, as at Microsoft.
pub const PERSONAL: Person = Person {
    key: "personal",
    object_id: "00000000-0000-0000-7c1e-5d3f1a2b4c60",
    tenant: "9188040d-6c67-4c5b-b112-36a304b66dad",
    login: "ada@outlook.example",
    name: "Ada (personal)",
    drive_type: "personal",
};

pub const WORK: Person = Person {
    key: "work",
    object_id: "6f0a3c52-8f1d-4b7e-9c55-2f8d1f0b7a11",
    tenant: "b3c1d7e4-52a6-4f0e-8d39-71c4a9e60f25",
    login: "ada@contoso.example",
    name: "Ada (Contoso)",
    drive_type: "business",
};

pub const PEOPLE: [&Person; 2] = [&PERSONAL, &WORK];

struct Item {
    owner: &'static Person,
    id: String,
    name: String,
    content_type: String,
    bytes: Vec<u8>,
    links: Vec<Link>,
}

struct Link {
    id: String,
    /// `anonymous` or `organization`.
    scope: String,
}

enum Answered {
    NotYet,
    No,
    By(&'static Person),
}

struct Device {
    user_code: String,
    client: String,
    scope: String,
    answered: Answered,
}

#[derive(Clone)]
struct Grant {
    who: &'static Person,
    client: String,
    scope: String,
}

/// What a test or the start page can make go wrong.
#[derive(Default)]
pub struct Trouble {
    /// Answer Graph calls of this method with this status.
    pub fail: Option<(&'static str, u16)>,
    /// Answer `createLink` with this status.
    pub fail_links: Option<u16>,
    /// Make every link one for anyone.
    pub widen_links: bool,
    /// No links for anyone, as many organizations have it.
    pub no_links_for_anyone: bool,
    pub is_full: bool,
}

pub struct State {
    pub trouble: Trouble,
    key: KeyPair,
    items: Vec<Item>,
    devices: HashMap<String, Device>,
    access: HashMap<String, (Grant, Instant)>,
    refresh: HashMap<String, Grant>,
    made: usize,
}

impl State {
    /// Ends every access token; the next call has to renew it.
    pub fn expire_tokens(&mut self) {
        self.access.clear();
    }

    /// Ends every sign-in, as after a changed password.
    pub fn sign_everyone_out(&mut self) {
        self.access.clear();
        self.refresh.clear();
    }

    fn device(&mut self, user_code: &str) -> Option<&mut Device> {
        let is_it = |device: &&mut Device| {
            device.user_code.eq_ignore_ascii_case(user_code.trim())
                && matches!(device.answered, Answered::NotYet)
        };
        self.devices.values_mut().find(is_it)
    }

    /// `who` types `user_code` on the sign-in page, or `None` says no. False
    /// for a code that isn't waiting.
    pub fn answer(&mut self, user_code: &str, who: Option<&'static Person>) -> bool {
        let Some(device) = self.device(user_code) else { return false };
        device.answered = who.map_or(Answered::No, Answered::By);
        true
    }

    /// A token without a sign-in, for a test of Graph alone.
    pub fn access_token(&mut self, who: &'static Person) -> String {
        let scope = login::SCOPES.join(" ");
        self.grant_access(&Grant { who, client: String::new(), scope })
    }

    fn grant_access(&mut self, grant: &Grant) -> String {
        let token = format!("access-{}", uuid::Uuid::new_v4());
        self.access.insert(token.clone(), (grant.clone(), Instant::now() + TOKEN_LIFE));
        token
    }

    fn linked(&self, link: &str) -> Option<(&Item, &Link)> {
        self.items.iter().find_map(|item| {
            item.links.iter().find(|known| known.id == link).map(|link| (item, link))
        })
    }

    pub fn names(&self) -> Vec<String> {
        self.items.iter().map(|item| item.name.clone()).collect()
    }

    pub fn link_count(&self) -> usize {
        self.items.iter().map(|item| item.links.len()).sum()
    }

    /// The file behind a link, whoever may see it.
    pub fn opened(&self, url: &str) -> Option<Vec<u8>> {
        let (_, link) = url.rsplit_once("/s/")?;
        self.linked(link).map(|(item, _)| item.bytes.clone())
    }
}

#[derive(Clone)]
pub struct MockOneDrive {
    address: String,
    state: Arc<Mutex<State>>,
}

impl MockOneDrive {
    /// Port 0 takes any free one.
    pub async fn start(port: u16) -> std::io::Result<Self> {
        let listener = tokio::net::TcpListener::bind(("127.0.0.1", port)).await?;
        let address = format!("http://{}", listener.local_addr()?);
        let key = KeyPair::generate(KeySize::Rsa2048).map_err(std::io::Error::other)?;
        let state = Arc::new(Mutex::new(State {
            trouble: Trouble::default(),
            key,
            items: Vec::new(),
            devices: HashMap::new(),
            access: HashMap::new(),
            refresh: HashMap::new(),
            made: 0,
        }));
        let mock = Self { address, state };
        let served = mock.clone();
        tokio::spawn(async move {
            while let Ok((stream, _)) = listener.accept().await {
                let mock = served.clone();
                tokio::spawn(async move {
                    let service = hyper::service::service_fn(move |req| mock.clone().serve(req));
                    let _ = hyper::server::conn::http1::Builder::new()
                        .serve_connection(TokioIo::new(stream), service)
                        .await;
                });
            }
        });
        Ok(mock)
    }

    pub fn address(&self) -> &str {
        &self.address
    }

    pub fn state(&self) -> MutexGuard<'_, State> {
        self.state.lock()
    }

    async fn serve(
        self,
        req: Request<hyper::body::Incoming>,
    ) -> Result<Response<Full<Bytes>>, Infallible> {
        let (parts, body) = req.into_parts();
        let Ok(body) = body.collect().await else {
            return Ok(Reply::text(400, "The request broke off").response());
        };
        let header = |name| parts.headers.get(name).and_then(|value| value.to_str().ok());
        let call = Call {
            method: parts.method,
            path: parts.uri.path().to_owned(),
            query: parts.uri.query().unwrap_or_default().to_owned(),
            token: header(header::AUTHORIZATION)
                .and_then(|value| value.strip_prefix("Bearer "))
                .map(str::to_owned),
            content_type: header(header::CONTENT_TYPE).unwrap_or_default().to_owned(),
            body: body.to_bytes(),
        };
        let mut state = self.state();
        let reply = if let Some(path) = call.path.strip_prefix("/v1.0") {
            graph::answer(&mut state, &self.address, &call, path)
        } else if let Some(path) = call.path.strip_prefix("/common") {
            login::answer(&mut state, &call, path)
        } else {
            pages::answer(&mut state, &call)
        };
        let reply = reply.unwrap_or_else(|| {
            eprintln!("[mock-onedrive] not known here: {} {}", call.method, call.path);
            Reply::text(404, "The mock doesn't know this address")
        });
        Ok(reply.response())
    }
}

struct Call {
    method: Method,
    path: String,
    query: String,
    token: Option<String>,
    content_type: String,
    body: Bytes,
}

impl Call {
    fn form(&self) -> HashMap<String, String> {
        url::form_urlencoded::parse(&self.body).into_owned().collect()
    }

    fn query(&self) -> HashMap<String, String> {
        url::form_urlencoded::parse(self.query.as_bytes()).into_owned().collect()
    }
}

struct Reply {
    status: u16,
    headers: Vec<(header::HeaderName, String)>,
    body: Bytes,
}

impl Reply {
    fn new(status: u16, content_type: &str, body: impl Into<Bytes>) -> Self {
        let headers = vec![(header::CONTENT_TYPE, content_type.to_owned())];
        Self { status, headers, body: body.into() }
    }

    fn text(status: u16, text: &str) -> Self {
        Self::new(status, "text/plain; charset=utf-8", text.to_owned())
    }

    fn json(status: u16, body: &Value) -> Self {
        Self::new(status, "application/json", body.to_string())
    }

    fn empty(status: u16) -> Self {
        Self { status, headers: Vec::new(), body: Bytes::new() }
    }

    fn with(mut self, name: header::HeaderName, value: impl Into<String>) -> Self {
        self.headers.push((name, value.into()));
        self
    }

    fn response(self) -> Response<Full<Bytes>> {
        let mut response = Response::new(Full::new(self.body));
        *response.status_mut() =
            StatusCode::from_u16(self.status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR);
        for (name, value) in self.headers {
            if let Ok(value) = value.parse() {
                response.headers_mut().insert(name, value);
            }
        }
        response
    }
}
