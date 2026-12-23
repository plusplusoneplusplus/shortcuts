//! With `COC_SERVICE_OWNER_SERVER_SERVICE=server` the front answers the
//! usage aggregates (`ListTokenUsage`, `ListTurnPerformance`) from the chat
//! database it owns, and leaves every other `ServerService` method to Node.
//! That the answers equal Node's is checked by coc's
//! `test/conformance/rust-front-server.conformance.test.ts`.

mod common;

use bytes::Bytes;
use coc_api::v1::{ListTokenUsageResponse, ListTurnPerformanceResponse};
use coc_api::Message;
use coc_base::service_owner::ServiceOwners;
use coc_base::store_owner::StoreOwners;
use coc_native_core::sqlite::Database;
use coc_native_core::store::process_ops::insert_process_json;
use coc_native_core::store::turn_performance::{
    ensure_turn_performance_table, record_turn, TurnPerformanceRecord,
};
use coc_server::rpc::Upstream;
use coc_server::services::{self, Answer, Code, Codec, Registry};
use coc_server::stores::Stores;
use common::Front;
use hyper::header::HeaderValue;
use serde_json::{json, Value};

const USAGE: &str = "coc.v1.ServerService/ListTokenUsage";
const PERFORMANCE: &str = "coc.v1.ServerService/ListTurnPerformance";

fn registry(stores: &Stores, owner: &str) -> Registry {
    let owners = [("COC_SERVICE_OWNER_SERVER_SERVICE".to_owned(), owner.to_owned())];
    let owners = ServiceOwners::from_vars(services::SERVED, owners).unwrap();
    // Nothing here asks the Node server.
    let node =
        Upstream { addr: "127.0.0.1:1".parse().unwrap(), secret: HeaderValue::from_static("s") };
    Registry::for_owners(&owners, &node, stores)
}

fn chat_stores() -> Stores {
    let owned = |key: &str| (key == "COC_STORE_OWNER_SQLITE").then(|| "server".to_owned());
    Stores::for_owners(&StoreOwners::from_env(owned).unwrap())
}

async fn call(registry: &Registry, method: &str, codec: Codec, body: Vec<u8>) -> Answer {
    registry.handler(method).unwrap()(codec, Bytes::from(body)).await
}

async fn ask(registry: &Registry, method: &str, request: Value) -> Answer {
    call(registry, method, Codec::Json, request.to_string().into_bytes()).await
}

fn text(answer: Answer) -> String {
    match answer {
        Answer::Message(bytes) => String::from_utf8(bytes.to_vec()).unwrap(),
        other => panic!("{other:?}"),
    }
}

/// The answer without its `generatedAt`, which is the time of the call.
fn timeless(answer: Answer) -> String {
    let text = text(answer);
    let at = text.find(r#""generatedAt":""#).expect("generatedAt");
    let end = at + text[at + 15..].find('"').unwrap() + 16;
    if text.as_bytes()[end] == b',' {
        format!("{}{}", &text[..at], &text[end + 1..])
    } else {
        let start = if text.as_bytes()[at - 1] == b',' { at - 1 } else { at };
        format!("{}{}", &text[..start], &text[end..])
    }
}

fn error(answer: Answer) -> (Code, String) {
    match answer {
        Answer::Error(error) => (error.code, error.message),
        other => panic!("{other:?}"),
    }
}

/// An open chat database and a second connection to it, as Node has.
async fn open(stores: &Stores) -> (tempfile::TempDir, Database) {
    let data = tempfile::tempdir().unwrap();
    stores.channel().get("sqlite", "open").unwrap()(json!({ "dataDir": data.path() }))
        .await
        .unwrap();
    let node_side = Database::open(data.path().join("processes.db"), false).unwrap();
    (data, node_side)
}

fn add_chat(database: &Database, id: &str, start: Value, metadata: Value, usage: Value) {
    let mut chat = json!({
        "id": id, "type": "chat", "promptPreview": id, "fullPrompt": id, "status": "completed",
        "startTime": start, "metadata": metadata,
    });
    if !usage.is_null() {
        chat["cumulativeTokenUsage"] = usage;
    }
    insert_process_json(database, &chat.to_string(), "[]").unwrap();
}

fn turn(id: &str, over: impl FnOnce(&mut TurnPerformanceRecord)) -> TurnPerformanceRecord {
    let mut record = TurnPerformanceRecord {
        id: id.to_owned(),
        process_id: "c1".to_owned(),
        turn_index: 0.0,
        provider: Some("claude".to_owned()),
        model: Some("m".to_owned()),
        started_at: "2026-01-02T03:04:05.000Z".to_owned(),
        ended_at: "2026-01-02T03:04:09.000Z".to_owned(),
        ttft_ms: Some(120.0),
        wall_ms: 4000.0,
        output_tokens: Some(40.0),
        tps_generation: Some(12.5),
        tps_wall: Some(10.0),
        status: "completed".to_owned(),
        ..Default::default()
    };
    over(&mut record);
    record
}

#[tokio::test]
async fn left_to_node_without_the_switch_the_store_or_an_open_database() {
    let stores = chat_stores();
    assert!(registry(&stores, "node").handler(USAGE).is_none());
    // The chat database stays in Node.
    assert!(registry(&Stores::default(), "server").handler(USAGE).is_none());
    let registry = registry(&stores, "server");
    assert_eq!(registry.methods(), [USAGE, PERFORMANCE], "every other method is Node's");
    // Node has not opened the database yet.
    assert_eq!(ask(&registry, USAGE, json!({})).await, Answer::Decline);
    assert_eq!(ask(&registry, PERFORMANCE, json!({})).await, Answer::Decline);
}

#[tokio::test]
async fn adds_up_token_usage_per_day_and_model_in_node_s_order() {
    let stores = chat_stores();
    let registry = registry(&stores, "server");
    let (_data, node) = open(&stores).await;
    assert_eq!(timeless(ask(&registry, USAGE, json!({})).await), "{}");

    let usage = |input: f64| {
        json!({
            "inputTokens": input, "outputTokens": 10, "cacheReadTokens": 0, "cacheWriteTokens": 0,
            "totalTokens": input + 10.0, "turnCount": 1, "duration": 1500.5, "cost": 0.25,
        })
    };
    let day = "2026-01-02T03:04:05.000Z";
    // Keys a JavaScript object lists first: "10" before "2", both before "zeta".
    add_chat(&node, "a", json!(day), json!({ "model": "zeta" }), usage(100.4));
    add_chat(&node, "b", json!(day), json!({ "model": "10" }), usage(1.0));
    add_chat(&node, "c", json!(day), json!({ "model": "2" }), usage(2.5));
    add_chat(&node, "d", json!(day), json!({ "provider": "codex" }), usage(3.0));
    add_chat(&node, "e", json!("2026-01-01T00:00:00.000Z"), json!({ "model": "zeta" }), usage(5.0));
    // Without usage, or with an array for it: no chat or empty counts.
    add_chat(&node, "f", json!(day), json!({ "model": "none" }), Value::Null);
    add_chat(&node, "g", json!(day), json!("not an object"), json!("text"));

    let answer = timeless(ask(&registry, USAGE, json!({})).await);
    let value: Value = serde_json::from_str(&answer).unwrap();
    let days = value["days"].as_array().unwrap();
    assert_eq!(days.len(), 2);
    assert_eq!(days[0]["date"], "2026-01-02", "newest first");
    let models: Vec<&str> =
        answer.match_indices(r#""byModel":{"#).map(|(at, _)| &answer[at..at + 30]).collect();
    assert!(models[0].starts_with(r#""byModel":{"2":"#), "{answer}");
    let first = &answer[..answer.find(r#""total""#).unwrap()];
    let order: Vec<usize> = [r#""2":"#, r#""10":"#, r#""zeta":"#, r#""codex (default model)":"#]
        .iter()
        .map(|key| first.find(key).unwrap_or_else(|| panic!("{key} in {first}")))
        .collect();
    assert!(order.windows(2).all(|pair| pair[0] < pair[1]), "{answer}");
    let zeta = &days[0]["byModel"]["zeta"];
    assert_eq!(zeta["inputTokens"], "100", "rounded to a whole int64");
    assert_eq!(zeta["durationMs"], "1501");
    assert_eq!(zeta["turnCount"], 1);
    assert_eq!(zeta["cost"], 0.25);
    assert_eq!(value["models"], json!(["10", "2", "codex (default model)", "zeta"]));
    assert!(!answer.contains("timeZone"));

    // The same in protobuf, entries in the same order.
    let Answer::Message(proto) = call(&registry, USAGE, Codec::Proto, Vec::new()).await else {
        panic!()
    };
    let decoded = ListTokenUsageResponse::decode(proto.as_ref()).unwrap();
    assert_eq!(decoded.days.len(), 2);
    assert_eq!(decoded.days[0].by_model["zeta"].input_tokens, 100);
    let at = |key: &[u8]| proto.windows(key.len()).position(|w| w == key).unwrap();
    assert!(at(b"\x0a\x012") < at(b"\x0a\x0210") && at(b"\x0a\x0210") < at(b"\x0a\x04zeta"));

    // A zone, and one Node ignores for its length.
    let zoned = text(ask(&registry, USAGE, json!({ "timeZone": "Asia/Tokyo" })).await);
    assert!(zoned.contains(r#""timeZone":"Asia/Tokyo""#), "{zoned}");
    assert!(zoned.contains(r#""date":"2026-01-02""#), "{zoned}");
    let long = "A".repeat(65);
    let utc = text(ask(&registry, USAGE, json!({ "timeZone": long })).await);
    assert!(!utc.contains("timeZone"), "{utc}");
    // Only the last day: nothing started that recently.
    assert_eq!(timeless(ask(&registry, USAGE, json!({ "days": 1 })).await), "{}");
    assert!(timeless(ask(&registry, USAGE, json!({ "days": -3 })).await).len() > 2, "all time");
}

#[tokio::test]
async fn damaged_chats_are_errors_named_by_what_failed() {
    let stores = chat_stores();
    let registry = registry(&stores, "server");
    let (_data, node) = open(&stores).await;
    let usage = json!({ "inputTokens": 1 });
    add_chat(&node, "bad-time", json!("not a time"), json!({}), usage);
    let (code, message) = error(ask(&registry, USAGE, json!({})).await);
    assert_eq!(code, Code::Internal);
    assert_eq!(message, "reading the token usage failed: Invalid time value");

    node.exec("DELETE FROM processes").unwrap();
    add_chat(
        &node,
        "bad-usage",
        json!("2026-01-01T00:00:00.000Z"),
        json!({}),
        json!({ "inputTokens": "x" }),
    );
    let (code, message) = error(ask(&registry, USAGE, json!({})).await);
    assert_eq!(code, Code::Internal);
    assert!(message.starts_with("reading a chat's token usage failed: "), "{message}");

    // A missing count is NaN, which is no 64-bit integer.
    node.exec("DELETE FROM processes").unwrap();
    add_chat(
        &node,
        "half",
        json!("2026-01-01T00:00:00.000Z"),
        json!({}),
        json!({ "outputTokens": 1 }),
    );
    let (code, message) = error(ask(&registry, USAGE, json!({})).await);
    assert_eq!(code, Code::Internal);
    assert!(message.starts_with("reading the token usage failed: "), "{message}");

    // A broken database.
    node.exec("DROP TABLE processes").unwrap();
    let (code, message) = error(ask(&registry, USAGE, json!({})).await);
    assert_eq!(code, Code::Internal);
    assert!(message.starts_with("reading the token usage failed: "), "{message}");
}

#[tokio::test]
async fn groups_turn_performance_as_node_does() {
    let stores = chat_stores();
    let registry = registry(&stores, "server");
    let (_data, node) = open(&stores).await;
    // Node creates the table when it starts; without it the read fails.
    let (code, message) = error(ask(&registry, PERFORMANCE, json!({})).await);
    assert_eq!(code, Code::Internal);
    assert!(message.starts_with("reading the turn performance failed: "), "{message}");

    ensure_turn_performance_table(&node).unwrap();
    assert_eq!(
        timeless(ask(&registry, PERFORMANCE, json!({})).await),
        r#"{"groupBy":["provider"]}"#
    );
    for record in [
        turn("t1", |_| {}),
        turn("t2", |r| {
            r.turn_index = 1.0;
            r.ttft_ms = None;
            r.output_tokens = None;
        }),
        turn("t3", |r| {
            r.process_id = "c2".into();
            r.provider = None;
            r.status = "errored".into();
        }),
        turn("t4", |r| {
            r.process_id = "c2".into();
            r.provider = Some("codex".into());
            r.model = Some("10".into());
            r.output_tokens = Some(2.5);
        }),
    ] {
        record_turn(&node, &record).unwrap();
    }

    let answer = timeless(
        ask(&registry, PERFORMANCE, json!({ "groupBy": ["turnIndex, model", "model"] })).await,
    );
    let value: Value = serde_json::from_str(&answer).unwrap();
    assert_eq!(value["groupBy"], json!(["turnIndex", "model"]));
    assert_eq!(value["totalEvents"], 3);
    assert_eq!(value["excludedNonCompleted"], 1);
    assert_eq!(value["excludedNoFirstToken"], 1);
    assert_eq!(value["excludedNoTokenUsage"], 1);
    let groups = value["groups"].as_array().unwrap();
    assert_eq!(groups.len(), 3);
    assert_eq!(groups[0]["key"], json!({ "turnIndex": 0, "model": "10" }));
    assert_eq!(groups[0]["outputTokens"], "3", "Math.round(2.5)");
    assert!(answer.contains(r#"{"key":{"turnIndex":0,"model":"10"},"turnCount":1,"#), "{answer}");
    assert_eq!(groups[2]["ttftMs"], json!({}), "n is 0: every field at its default");
    assert_eq!(groups[0]["ttftMs"]["p50"], 120.0);

    // One chat's first turns, the last days.
    let one = timeless(
        ask(&registry, PERFORMANCE, json!({ "chatId": "c2", "firstTurnOnly": true, "days": 3 }))
            .await,
    );
    let one: Value = serde_json::from_str(&one).unwrap();
    assert_eq!(one["days"], 3);
    assert!(one.get("groups").is_none(), "started long before the last 3 days: {one}");
    let one = timeless(
        ask(&registry, PERFORMANCE, json!({ "chatId": "c2", "firstTurnOnly": true })).await,
    );
    let one: Value = serde_json::from_str(&one).unwrap();
    assert_eq!(one["groups"][0]["key"], json!({ "provider": "codex" }));
    assert_eq!(one["excludedNonCompleted"], 1);

    let Answer::Message(proto) = call(&registry, PERFORMANCE, Codec::Proto, Vec::new()).await
    else {
        panic!()
    };
    let decoded = ListTurnPerformanceResponse::decode(proto.as_ref()).unwrap();
    assert_eq!(decoded.groups.len(), 2);
    assert_eq!(decoded.group_by, ["provider"]);

    let (code, message) =
        error(ask(&registry, PERFORMANCE, json!({ "groupBy": ["model,", " colour "] })).await);
    assert_eq!(code, Code::InvalidArgument);
    assert_eq!(
        message,
        "Invalid groupBy \"colour\". \
         Valid dimensions: provider, model, workspace, kind, turnIndex, day"
    );
}

#[tokio::test]
async fn answers_through_the_front_and_in_batches() {
    let front = Front::start("SERVER_SERVICE").await;
    assert_eq!(front.rpc("ServerService/ListTokenUsage", json!({})).await, "node", "not open yet");
    assert_eq!(front.rpc("ServerService/ListRemoteServers", json!({})).await, "node");
    let data = tempfile::tempdir().unwrap();
    front.store("sqlite/open", json!({ "dataDir": data.path() })).await;
    front.node_got();
    let answer = front.rpc("ServerService/ListTokenUsage", json!({})).await;
    assert!(answer["generatedAt"].is_string(), "{answer}");
    for method in
        ["ListRemoteServers", "GetRemoteServer", "ListTerminals", "ListDevices", "GetServer"]
    {
        assert_eq!(front.rpc(&format!("ServerService/{method}"), json!({})).await, "node");
    }
    assert_eq!(front.node_got().len(), 5);

    let read = json!({ "method": USAGE, "requestJson": "{}" }).to_string().into_bytes();
    let body = [br#"{"reads":["#.as_slice(), &read, b"]}"].concat();
    let mut envelope = vec![0];
    envelope.extend((body.len() as u32).to_be_bytes());
    envelope.extend(body);
    let batch = front.batch(envelope).await;
    assert!(batch.contains(r#"{"responseJson":"{\"generatedAt\""#), "{batch}");
    assert!(front.node_got().is_empty(), "the batch's only read is answered here");
}
