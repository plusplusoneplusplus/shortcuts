//! With `COC_STORE_OWNER_PEER_CHANNEL=server` this process keeps the event
//! channel to other CoC servers and answers `PeerService`; Node's handlers
//! run each received event (`peer-event`). The other server here is the
//! channel itself, dialing this front as a real peer would.

mod common;

use std::sync::{Arc, Mutex};
use std::time::Duration;

use coc_api::v1::PeerEvent;
use coc_native_core::peer_channel::{HandleFuture, Inbound, Options, Peer, PeerChannel};
use coc_server::peer_links::PeerLinks;
use common::{Answers, Front, NodeAnswer};
use serde_json::{json, Value};

/// The other server's handlers: they keep what came and answer `"<type> done"`.
#[derive(Default)]
struct Got(Mutex<Vec<(String, String)>>);

impl Inbound for Got {
    fn handle(&self, sender: &str, event: PeerEvent) -> HandleFuture {
        self.0.lock().unwrap().push((sender.to_owned(), event.payload_json.clone()));
        let answer = format!("\"{} done\"", event.r#type);
        Box::pin(async move { Ok(Some(answer)) })
    }
}

/// Node's handler answers `{"ran": <payload>}`, and fails for `"fail"`
/// (`{result}` or `{failed}`, as `peer-event` answers).
fn node_handlers() -> Answers {
    Answers::from([(
        "peer-event",
        NodeAnswer::reply(|body| {
            let body: Value = serde_json::from_str(body).unwrap();
            let payload = body["event"]["payloadJson"].as_str().unwrap().to_owned();
            if payload == "\"fail\"" {
                return json!({ "result": { "failed": "it failed" } }).to_string();
            }
            let result = json!({ "ran": payload, "dialedIn": body["dialedIn"] }).to_string();
            json!({ "result": { "result": result } }).to_string()
        }),
    )])
}

async fn eventually<T>(mut check: impl FnMut() -> Option<T>) -> T {
    for _ in 0..500 {
        if let Some(found) = check() {
            return found;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    panic!("never happened");
}

struct Pair {
    links: PeerLinks,
    front: Front,
    other: Arc<PeerChannel>,
    got: Arc<Got>,
}

async fn pair() -> Pair {
    let links = PeerLinks::default();
    links.open_at("here", None, Some(Duration::from_millis(200))).unwrap();
    let front = Front::with_peer_links(links.clone(), node_handlers()).await;
    let got = Arc::new(Got::default());
    let mut options = Options::new("there", None);
    options.retry_max = Duration::from_millis(200);
    let other = Arc::new(PeerChannel::open(options, got.clone()).unwrap());
    other.set_peers(vec![Peer { identity: "here".into(), url: front.url() }]);
    Pair { links, front, other, got }
}

#[tokio::test(flavor = "multi_thread")]
async fn events_from_a_server_that_dials_in_run_with_nodes_handlers() {
    let Pair { front, other, links, .. } = pair().await;
    other.send("here", "note", "\"hello\"", None, None).unwrap();
    let seen = eventually(|| {
        let got = front.node_got();
        got.into_iter().find(|(path, _)| path.ends_with("/query/peer-event"))
    })
    .await;
    let body: Value = serde_json::from_str(&seen.1).unwrap();
    assert_eq!(body["sender"], "there");
    assert_eq!(body["event"]["type"], "note");
    assert_eq!(body["dialedIn"], true);

    let answer = other.request("here", "ask", "\"q\"", Duration::from_secs(5)).await.unwrap();
    let answer: Value = serde_json::from_str(&answer.unwrap()).unwrap();
    assert_eq!(answer["ran"], "\"q\"");

    // A failing handler is not handled, so the sender keeps it.
    let failed = other.request("here", "ask", "\"fail\"", Duration::from_secs(5)).await;
    assert_eq!(failed.unwrap_err(), "it failed");
    assert_eq!(links.status_json().as_array().unwrap().len(), 0);
}

#[tokio::test(flavor = "multi_thread")]
async fn events_and_requests_go_down_the_stream_of_a_server_this_one_cannot_dial() {
    let Pair { links, other, got, .. } = pair().await;
    // The other server's stream opens once it has reached this one.
    eventually(|| other.status().first().filter(|link| link.connected).cloned()).await;
    links.send("there", "note", "\"down the stream\"", None, None).unwrap();
    let came = eventually(|| got.0.lock().unwrap().first().cloned()).await;
    assert_eq!(came, ("here".to_owned(), "\"down the stream\"".to_owned()));

    let answer = links.request("there", "ask", "\"q\"", Duration::from_secs(5)).await.unwrap();
    assert_eq!(answer.as_deref(), Some("\"ask done\""));

    let unknown = links.request("nobody", "ask", "{}", Duration::from_secs(1)).await;
    let why = "server nobody cannot be reached from here and has no connection open to this server";
    assert_eq!(unknown.unwrap_err(), why);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_call_for_another_server_changes_nothing() {
    let Pair { front, .. } = pair().await;
    let deliver = json!({
        "from": "there",
        "to": "someone-else",
        "events": [{ "id": "e1", "type": "note", "payloadJson": "1", "seq": "1", "epoch": "x" }],
    });
    let refused = front.rpc("PeerService/Deliver", deliver.clone()).await;
    assert_eq!(refused["code"], "failed_precondition");
    assert!(refused["message"]
        .as_str()
        .unwrap()
        .starts_with("this server is here, not someone-else"));
    assert!(front.node_got().iter().all(|(path, _)| !path.ends_with("/query/peer-event")));

    // Node hands on what reached it from another address: the same answers.
    let request = deliver.to_string();
    let answer =
        front.store("peer_channel/rpc", json!({ "method": "Deliver", "request": request })).await;
    assert_eq!(answer["result"]["error"]["code"], "failed_precondition");
    let mut here = deliver;
    here["to"] = json!("here");
    let request = here.to_string();
    let answer =
        front.store("peer_channel/rpc", json!({ "method": "Deliver", "request": request })).await;
    let response: Value =
        serde_json::from_str(answer["result"]["response"].as_str().unwrap()).unwrap();
    assert_eq!(response["results"][0]["accepted"], true);
    let ran: Value =
        serde_json::from_str(response["results"][0]["resultJson"].as_str().unwrap()).unwrap();
    assert_eq!(ran, json!({ "ran": "1", "dialedIn": true }));
    let missing = json!({ "events": [] }).to_string();
    let answer =
        front.store("peer_channel/rpc", json!({ "method": "Deliver", "request": missing })).await;
    assert_eq!(answer["result"]["error"]["message"], "from is required");
}

fn rpc_call(path: &str, body: &str) -> String {
    use base64::Engine;
    let body = base64::engine::general_purpose::STANDARD.encode(body);
    json!({ "path": path, "header": { "content-type": "application/json" }, "body": body })
        .to_string()
}

fn decoded(answer: &Value) -> Value {
    use base64::Engine;
    let body = answer["body"].as_str().unwrap();
    let bytes = base64::engine::general_purpose::STANDARD.decode(body).unwrap();
    serde_json::from_slice(&bytes).unwrap()
}

#[tokio::test(flavor = "multi_thread")]
async fn calls_from_another_server_are_checked_here_and_answered_here_or_by_node() {
    use coc_api::v1::{Extension, GetExtensionRequest, GetExtensionResponse};
    use coc_server::services::{Answer, Code, ConnectError, Registry};

    let links = PeerLinks::default();
    links.open_at("here", None, Some(Duration::from_millis(200))).unwrap();
    // This front answers GetExtension; every other method is Node's.
    let mut registry = Registry::default();
    registry.register_unary(
        "coc.v1.ExtensionService/GetExtension",
        |request: GetExtensionRequest| async move {
            if request.id == "missing" {
                return Err(Answer::Error(ConnectError::new(Code::NotFound, "no such extension")));
            }
            let extension = Extension { id: request.id, ..Default::default() };
            Ok(GetExtensionResponse { extension: Some(extension), ..Default::default() })
        },
    );
    links.answer_calls(&registry);
    let mut answers = node_handlers();
    answers.insert(
        "peer-rpc",
        NodeAnswer::reply(|body| {
            let body: Value = serde_json::from_str(body).unwrap();
            let answer = json!({
                "status": 200,
                "header": { "content-type": "application/json" },
                "trailer": {},
                "body": body["call"]["body"],
                "from": body["from"],
                "path": body["call"]["path"],
                "headers": body["call"]["header"],
            });
            json!({ "result": answer }).to_string()
        }),
    );
    let front = Front::with_peer_links(links.clone(), answers).await;
    let mut options = Options::new("there", None);
    options.retry_max = Duration::from_millis(200);
    let other = PeerChannel::open(options, Arc::new(Got::default())).unwrap();
    other.set_peers(vec![Peer { identity: "here".into(), url: front.url() }]);
    let call = |path: &str, body: &str| {
        let payload = rpc_call(path, body);
        let other = &other;
        async move {
            let answer = other.request("here", "rpc.call", &payload, Duration::from_secs(5)).await;
            answer.map(|answer| serde_json::from_str::<Value>(&answer.unwrap()).unwrap())
        }
    };

    let here = call("/coc.v1.ExtensionService/GetExtension", r#"{"id":"skill-a"}"#).await.unwrap();
    assert_eq!(here["status"], 200);
    assert_eq!(here["header"]["content-type"], "application/json");
    assert_eq!(decoded(&here), json!({ "extension": { "id": "skill-a" } }));
    let missing =
        call("/coc.v1.ExtensionService/GetExtension", r#"{"id":"missing"}"#).await.unwrap();
    assert_eq!(missing["status"], 404);
    assert_eq!(decoded(&missing), json!({ "code": "not_found", "message": "no such extension" }));

    let node = call("/coc.v1.ChatService/GetChat", r#"{"id":"c1"}"#).await.unwrap();
    assert_eq!(node["from"], "there");
    assert_eq!(node["path"], "/coc.v1.ChatService/GetChat");
    assert_eq!(node["headers"], json!({ "content-type": "application/json" }));
    assert_eq!(decoded(&node), json!({ "id": "c1" }));

    // Refused here, in the words a caller shows as "update CoC there".
    let refused = call("/coc.v1.ChatService/DeleteChat", "{}").await.unwrap_err();
    assert_eq!(refused, "/coc.v1.ChatService/DeleteChat cannot be called from another server");
    let parked = r#"{"updateMask":"state","sandbox":{"state":"SANDBOX_STATE_RUNNING"}}"#;
    let refused = call("/coc.v1.SandboxService/UpdateSandbox", parked).await.unwrap_err();
    assert!(refused.ends_with("cannot be called from another server"));
    let to_node = front.node_got();
    let ran: Vec<_> =
        to_node.iter().filter(|(path, _)| path.ends_with("/query/peer-rpc")).collect();
    assert_eq!(ran.len(), 1);
    assert!(to_node.iter().all(|(path, _)| !path.ends_with("/query/peer-event")));
}
