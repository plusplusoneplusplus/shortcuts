//! Running with no Node server (`--without-node`, `COC_SERVER_WITHOUT_NODE=1`):
//! what is still Node's is missing, and says so.
//!
//! Handlers know the Node server by an address ([`Upstream`](crate::rpc::Upstream)).
//! Here that address is this module's own loopback port, which refuses every
//! request in the form its caller reads and names in the log, once, what was
//! asked of Node. Only what [`OwnAnswers`] knows gets an answer.

use std::collections::BTreeSet;
use std::convert::Infallible;
use std::io;
use std::net::SocketAddr;
use std::sync::{Arc, Mutex, PoisonError};

use bytes::{Bytes, BytesMut};
use coc_base::service_owner::{env_var, ServiceOwners};
use coc_base::store_owner::{StoreOwner, StoreOwners};
use coc_base::turn_owner::TurnOwners;
use futures_util::stream;
use http_body_util::combinators::UnsyncBoxBody;
use http_body_util::{BodyExt, Full, StreamBody};
use hyper::body::{Frame, Incoming};
use hyper::header::{self, HeaderValue};
use hyper::service::service_fn;
use hyper::{Request, Response, StatusCode};
use hyper_util::rt::TokioIo;
use tokio::net::TcpListener;

use crate::internal;
use crate::own_answers::OwnAnswers;
use crate::own_chat_activity;
use crate::phone_ports::decoded_path;
use crate::proxy::is_upgrade;
use crate::services::{
    add_http_cors, event_service, from_elsewhere, Answer, Code, Codec, ConnectError, SERVED,
};
use crate::streams;

/// The switches that leave to Node what this process then misses, for its log.
pub fn missing(stores: &StoreOwners, services: &ServiceOwners, turns: &TurnOwners) -> Vec<String> {
    let node = StoreOwner::Node;
    let mut missing: Vec<String> = stores
        .iter()
        .filter(|(_, owner)| *owner == node)
        .map(|(store, _)| store.env_var())
        .collect();
    missing.extend(SERVED.iter().filter(|name| services.owner(name) == node).map(|s| env_var(s)));
    missing.extend(turns.iter().filter(|(_, owner)| *owner == node).map(|(t, _)| t.env_var()));
    missing
}

const MESSAGING: &str = "coc.v1.MessagingService/";
/// What is said of the chat apps while they are off (`owner_defaults.rs`).
pub const NO_CHAT_APPS: &str =
    "messages in Slack, Telegram, Teams and WhatsApp aren't available yet on a CoC server without Node";

/// Take the Node server's place on a loopback port, until the runtime ends.
pub async fn stand_in(answers: Arc<OwnAnswers>) -> io::Result<SocketAddr> {
    let listener = internal::bind_loopback().await?;
    let addr = listener.local_addr()?;
    tokio::spawn(serve(listener, answers));
    Ok(addr)
}

async fn serve(listener: TcpListener, answers: Arc<OwnAnswers>) {
    let asked: Arc<Mutex<BTreeSet<String>>> = Arc::default();
    loop {
        let Ok((stream, _)) = listener.accept().await else {
            // Out of file descriptors, say: wait for some to come back.
            tokio::time::sleep(std::time::Duration::from_millis(100)).await;
            continue;
        };
        let (asked, answers) = (Arc::clone(&asked), Arc::clone(&answers));
        tokio::spawn(async move {
            let service = service_fn(|req: Request<Incoming>| async {
                let (parts, body) = req.into_parts();
                let req = Request::from_parts(parts, ());
                if let Some(name) = own_stream(&req) {
                    if let Some(stream) = answer_stream(&answers, name, body).await {
                        return Ok::<_, Infallible>(stream);
                    }
                    return Ok(refuse(&asked, &answers, &req).map(BodyExt::boxed_unsync));
                }
                let answer = match own_answer(&answers, &req, body).await {
                    Some(answer) => answer,
                    None => refuse(&asked, &answers, &req),
                };
                Ok(answer.map(BodyExt::boxed_unsync))
            });
            let connection = hyper::server::conn::http1::Builder::new()
                .serve_connection(TokioIo::new(stream), service);
            let _ = connection.await;
        });
    }
}

/// Refuse what this process can't answer, and name it in the log once.
fn refuse(
    asked: &Mutex<BTreeSet<String>>,
    answers: &OwnAnswers,
    req: &Request<()>,
) -> Response<Full<Bytes>> {
    if let Some(answer) = no_such_route(answers, req) {
        return answer;
    }
    if is_upgrade(req.headers()) && from_elsewhere(req.headers()) {
        let forbidden = r#"{"error":"Forbidden"}"#;
        return json_answer(StatusCode::FORBIDDEN, forbidden.into());
    }
    let what = asked_for(answers, req);
    let news = asked.lock().unwrap_or_else(PoisonError::into_inner).insert(what.clone());
    if news {
        eprintln!("[coc-server] missing without Node: {what}");
    }
    let method = req.uri().path().strip_prefix("/rpc/").unwrap_or_default();
    // Of the events, only those messages are not here.
    if answers.stores.teams_chats.is_none()
        && (method == event_service::WATCH || method.starts_with(MESSAGING))
    {
        return refusal(req, NO_CHAT_APPS);
    }
    refusal(req, &format!("this CoC server runs without Node, which {what} still needs"))
}

/// Node's answer at an address of the API that no server has.
fn no_such_route(answers: &OwnAnswers, req: &Request<()>) -> Option<Response<Full<Bytes>>> {
    let path = decoded_path(req.uri().path()).filter(|_| req.uri().path().starts_with("/api/"))?;
    if answers.has_route(req.method(), req.uri()) {
        return None;
    }
    let error = serde_json::json!({ "error": format!("API route not found: {path}") });
    let kind = "application/json; charset=utf-8";
    let mut answer = answered(StatusCode::NOT_FOUND, kind, error.to_string().into());
    add_http_cors(answer.headers_mut(), req.headers());
    Some(answer)
}

/// The name of a stream this process has. Only this process may follow it, as
/// for [`own_answer`].
fn own_stream(req: &Request<()>) -> Option<&str> {
    let name = req.uri().path().strip_prefix(internal::PATH_PREFIX)?.strip_prefix("stream/")?;
    let own = matches!(
        name,
        "changes"
            | "run-task"
            | "page-updates"
            | "browser-updates"
            | "chat-hold"
            | "project-chat-changes"
            | "chat-activity"
            | "chat-reply"
    ) || name.starts_with("canvas-");
    (own && !req.headers().contains_key("x-forwarded-for")).then_some(name)
}

/// A stream of JSON lines.
async fn answer_stream(
    answers: &Arc<OwnAnswers>,
    name: &str,
    body: Incoming,
) -> Option<Response<UnsyncBoxBody<Bytes, Infallible>>> {
    let line = |value: serde_json::Value| Ok(Frame::data((value.to_string() + "\n").into()));
    if name != "changes" {
        let body = body.collect().await.map(|body| body.to_bytes()).unwrap_or_default();
        let body = serde_json::from_slice(&body).unwrap_or_default();
        let lines = match name {
            "run-task" => answers.run_task(body)?,
            "chat-hold" => answers.hold_chat(&body)?,
            "project-chat-changes" => answers.care.follow()?,
            "chat-activity" => own_chat_activity::activity(answers.stores.chats.as_ref()?, &body)?,
            "chat-reply" => own_chat_activity::replies(),
            "page-updates" | "browser-updates" => answers.browser.follow(name)?,
            _ => answers.canvases.as_ref()?.follow(name, &body)?,
        };
        let lines = stream::unfold(lines, move |mut lines| async move {
            Some((line(lines.recv().await?), lines))
        });
        return Some(Response::new(StreamBody::new(lines).boxed_unsync()));
    }
    // The changes, a line for those that belong together (coc's
    // `rpc/changes-front.ts`). It ends for a reader that falls behind, which
    // then knows that it missed some.
    let lines = stream::unfold(answers.changes.follow(), move |mut changes| async move {
        let signals = changes.recv().await.ok()?;
        Some((line(serde_json::json!(*signals)), changes))
    });
    Some(Response::new(StreamBody::new(lines).boxed_unsync()))
}

/// The answer to a question this process knows. Only this process may ask: a
/// client's request, passed on by the front, always says where it came from,
/// and gets an answer only when it is about a chat that does not exist.
async fn own_answer(
    answers: &OwnAnswers,
    req: &Request<()>,
    body: Incoming,
) -> Option<Response<Full<Bytes>>> {
    let from_client = req.headers().contains_key("x-forwarded-for");
    let path = req.uri().path();
    if let Some(method) = path.strip_prefix("/rpc/") {
        let codec = Codec::of(req.headers().get(header::CONTENT_TYPE)?.to_str().ok()?)?;
        let call = answers.call(method).filter(|_| !from_client);
        let body = body.collect().await.map(|body| body.to_bytes()).unwrap_or_default();
        let answer = match call {
            Some(call) => call(codec, body).await,
            None => answers.no_such_chat(method, codec, body).await?,
        };
        return match answer {
            Answer::Message(message) => {
                Some(answered(StatusCode::OK, codec.content_type(), message))
            }
            Answer::Error(error) => Some(json_answer(error.code.status(), error.json())),
            Answer::Decline => None,
        };
    }
    if from_client {
        return None;
    }
    let path = path.strip_prefix(internal::PATH_PREFIX)?;
    if let Some(name) = path.strip_prefix("event/") {
        let body = body.collect().await.map(|body| body.to_bytes()).unwrap_or_default();
        let body = serde_json::from_slice(&body).unwrap_or_default();
        let answer = serde_json::json!({ "result": null });
        return answers
            .hear(name, &body)
            .await
            .then(|| json_answer(StatusCode::OK, answer.to_string()));
    }
    let name = path.strip_prefix("query/")?;
    let body = body.collect().await.map(|body| body.to_bytes()).unwrap_or_default();
    let body = serde_json::from_slice(&body).unwrap_or_default();
    let (status, body) = match answers.answer(name, &body).await? {
        Ok(result) => (StatusCode::OK, serde_json::json!({ "result": result })),
        Err(error) => {
            eprintln!("[coc-server] answering the query {name} failed: {error}");
            (StatusCode::INTERNAL_SERVER_ERROR, serde_json::json!({ "error": error }))
        }
    };
    Some(json_answer(status, body.to_string()))
}

/// The request as the log and the errors name it. A path may hold ids and
/// file names, so only its first two parts are told.
fn asked_for(answers: &OwnAnswers, req: &Request<()>) -> String {
    let path = req.uri().path();
    if let Some(call) = path.strip_prefix(internal::PATH_PREFIX) {
        return match call.split_once('/') {
            Some((kind, name)) => format!("the {kind} {name}"),
            None => call.to_owned(),
        };
    }
    if let Some(method) = path.strip_prefix("/rpc/") {
        // A service here may leave a kind of request to Node.
        return match answers.serves(method) {
            true => format!("some kind of request to {method}"),
            false => method.to_owned(),
        };
    }
    let known: Vec<&str> = path.split('/').skip(1).take(2).collect();
    format!("{} /{}", req.method(), known.join("/"))
}

/// Connect's error for a call or a stream, plain JSON for the rest.
fn refusal(req: &Request<()>, message: &str) -> Response<Full<Bytes>> {
    let error = ConnectError::new(Code::Unimplemented, message);
    let content_type = req.headers().get(header::CONTENT_TYPE).cloned();
    let stream = content_type
        .filter(|kind| kind.to_str().is_ok_and(|kind| kind.starts_with("application/connect+")));
    if let Some(kind) = stream {
        let mut body = BytesMut::new();
        streams::put_envelope(&mut body, streams::END_STREAM, &streams::end_with(&error));
        let mut answer = Response::new(Full::new(body.freeze()));
        answer.headers_mut().insert(header::CONTENT_TYPE, kind);
        return answer;
    }
    let body = if req.uri().path().starts_with("/rpc/") {
        error.json()
    } else {
        serde_json::json!({ "error": message }).to_string()
    };
    json_answer(StatusCode::NOT_IMPLEMENTED, body)
}

pub(crate) fn json_answer(status: StatusCode, body: String) -> Response<Full<Bytes>> {
    answered(status, "application/json", body.into())
}

fn answered(status: StatusCode, kind: &'static str, body: Bytes) -> Response<Full<Bytes>> {
    let mut answer = Response::new(Full::new(body));
    *answer.status_mut() = status;
    let kind = HeaderValue::from_static(kind);
    answer.headers_mut().insert(header::CONTENT_TYPE, kind);
    answer
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn names_the_switches_that_need_node() {
        let vars = |name: &str| (name == "COC_STORE_OWNER_SETTINGS").then(|| "server".to_owned());
        let stores = StoreOwners::from_env(vars).unwrap();
        let missing = missing(&stores, &ServiceOwners::default(), &TurnOwners::default());
        let has = |switch: &str| missing.iter().any(|name| name == switch);
        assert!(has("COC_STORE_OWNER_SQLITE"), "{missing:?}");
        assert!(has("COC_SERVICE_OWNER_CHAT_SERVICE"), "{missing:?}");
        assert!(has("COC_TURN_OWNER_CLAUDE"), "{missing:?}");
        assert!(!has("COC_STORE_OWNER_SETTINGS"), "{missing:?}");
    }
}
