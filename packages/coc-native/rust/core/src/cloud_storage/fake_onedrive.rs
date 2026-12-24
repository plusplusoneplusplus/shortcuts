//! An in-memory OneDrive that speaks the part of Microsoft Graph CoC uses.

use std::convert::Infallible;
use std::sync::Arc;

use async_trait::async_trait;
use bytes::Bytes;
use http_body_util::{BodyExt, Full};
use hyper::{Method, Request, Response};
use hyper_util::rt::TokioIo;
use parking_lot::{Mutex, MutexGuard};
use serde_json::{json, Value};

use super::onedrive::OneDrive;
use super::{Stored, TokenSource};

/// Gives out `first`, then `renewed`.
pub struct Tokens;

#[async_trait]
impl TokenSource for Tokens {
    async fn token(&self, renew: bool) -> Stored<String> {
        Ok(if renew { "renewed" } else { "first" }.into())
    }
}

struct Item {
    id: String,
    name: String,
    bytes: Vec<u8>,
    /// Permission id and scope.
    links: Vec<(String, String)>,
}

#[derive(Default)]
pub struct State {
    pub token: String,
    /// Answer calls of this method with this status.
    pub fail: Option<(&'static str, u16)>,
    /// Answer `createLink` with this status.
    pub fail_links: Option<u16>,
    /// Make every link one for anyone.
    pub widen_links: bool,
    drive_type: String,
    items: Vec<Item>,
    made: usize,
}

pub struct FakeOneDrive {
    base: String,
    state: Arc<Mutex<State>>,
}

impl FakeOneDrive {
    pub async fn start(drive_type: &str) -> Self {
        let state =
            State { token: "first".into(), drive_type: drive_type.into(), ..State::default() };
        let state = Arc::new(Mutex::new(state));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let served = state.clone();
        tokio::spawn(async move {
            while let Ok((stream, _)) = listener.accept().await {
                let state = served.clone();
                tokio::spawn(async move {
                    let service = hyper::service::service_fn(move |req| serve(state.clone(), req));
                    let _ = hyper::server::conn::http1::Builder::new()
                        .serve_connection(TokioIo::new(stream), service)
                        .await;
                });
            }
        });
        Self { base, state }
    }

    pub fn drive(&self) -> OneDrive {
        self.drive_of("me")
    }

    pub fn drive_of(&self, account: &str) -> OneDrive {
        OneDrive::at(&self.base, account, Arc::new(Tokens)).unwrap()
    }

    pub fn state(&self) -> MutexGuard<'_, State> {
        self.state.lock()
    }

    pub fn names(&self) -> Vec<String> {
        self.state().items.iter().map(|item| item.name.clone()).collect()
    }

    pub fn link_count(&self) -> usize {
        self.state().items.iter().map(|item| item.links.len()).sum()
    }

    /// What someone with the link sees.
    pub fn opened(&self, url: &str) -> Option<Vec<u8>> {
        let id = url.strip_prefix("https://1drv.example/")?;
        let state = self.state();
        let item = state.items.iter().find(|item| item.links.iter().any(|link| link.0 == id))?;
        Some(item.bytes.clone())
    }
}

async fn serve(
    state: Arc<Mutex<State>>,
    req: Request<hyper::body::Incoming>,
) -> Result<Response<Full<Bytes>>, Infallible> {
    let (parts, body) = req.into_parts();
    let body = body.collect().await.unwrap().to_bytes();
    let sent = parts.headers.get("authorization").and_then(|value| value.to_str().ok());
    let mut state = state.lock();
    let (status, answer) = if sent != Some(&format!("Bearer {}", state.token)) {
        failure(401)
    } else {
        match state.fail {
            Some((method, status)) if parts.method == method => failure(status),
            _ => answer(&mut state, &parts.method, &parts.uri, &body),
        }
    };
    let body = if answer.is_null() { String::new() } else { answer.to_string() };
    Ok(Response::builder().status(status).body(Full::new(body.into())).unwrap())
}

fn failure(status: u16) -> (u16, Value) {
    (status, json!({ "error": { "code": "someCode", "message": "Secret plan.md failed" } }))
}

fn decoded(text: &str) -> String {
    let pair = format!("x={}", text.replace('+', "%2B"));
    url::form_urlencoded::parse(pair.as_bytes()).next().unwrap().1.into_owned()
}

fn answer(state: &mut State, method: &Method, uri: &hyper::Uri, body: &[u8]) -> (u16, Value) {
    let path = uri.path();
    if (method, path) == (&Method::GET, "/me/drive") {
        return (200, json!({ "driveType": state.drive_type }));
    }
    if let Some(name) = path.strip_prefix("/me/drive/special/approot:/") {
        assert_eq!(uri.query(), Some("@microsoft.graph.conflictBehavior=rename"));
        let name = decoded(name.strip_suffix(":/content").unwrap());
        state.made += 1;
        let id = format!("ABC!{}", state.made);
        let taken = state.items.iter().filter(|item| item.name == name).count();
        let (stem, extension) = name.rsplit_once('.').unwrap();
        let name = if taken > 0 { format!("{stem} {taken}.{extension}") } else { name };
        state.items.push(Item { id: id.clone(), name, bytes: body.to_vec(), links: Vec::new() });
        return (201, json!({ "id": id }));
    }
    let mut rest = path.strip_prefix("/me/drive/items/").unwrap().split('/').map(decoded);
    let id = rest.next().unwrap();
    let Some(at) = state.items.iter().position(|item| item.id == id) else {
        return failure(404);
    };
    match (method.as_str(), rest.next().as_deref(), rest.next()) {
        ("DELETE", None, None) => {
            state.items.remove(at);
            (204, Value::Null)
        }
        ("PUT", Some("content"), None) => {
            state.items[at].bytes = body.to_vec();
            (200, json!({ "id": id }))
        }
        ("POST", Some("createLink"), None) => {
            if let Some(status) = state.fail_links {
                return failure(status);
            }
            let asked: Value = serde_json::from_slice(body).unwrap();
            let scope =
                if state.widen_links { "anonymous" } else { asked["scope"].as_str().unwrap() };
            let links = &mut state.items[at].links;
            // OneDrive answers the link it already has for these people.
            let known = links.iter().find(|link| link.1 == scope).map(|link| link.0.clone());
            let link = known.unwrap_or_else(|| {
                links.push((format!("{id}-{scope}"), scope.to_owned()));
                format!("{id}-{scope}")
            });
            let url = format!("https://1drv.example/{link}");
            let made = json!({ "type": asked["type"], "scope": scope, "webUrl": url });
            (201, json!({ "id": link, "link": made }))
        }
        ("DELETE", Some("permissions"), Some(link)) => {
            let links = &mut state.items[at].links;
            let before = links.len();
            links.retain(|known| known.0 != link);
            if links.len() == before {
                failure(404)
            } else {
                (204, Value::Null)
            }
        }
        other => panic!("unexpected call {other:?}"),
    }
}
