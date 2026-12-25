//! With `COC_SERVICE_OWNER_SERVER_SERVICE=server` the front answers the
//! usage aggregates (`ListTokenUsage`, `ListTurnPerformance`) from the chat
//! database it owns, and the phone pairing methods while it owns the pairings.
//! `RestartServer` without a serve loop is asked of Node, and `WipeData`
//! deletes only once Node has closed the canvases. Every other `ServerService`
//! method is left to Node.
//! That the answers equal Node's is checked by coc's
//! `test/conformance/rust-front-server.conformance.test.ts`.

mod common;

use base64::prelude::{Engine, BASE64_URL_SAFE_NO_PAD};
use bytes::Bytes;
use coc_api::v1::{ListTokenUsageResponse, ListTurnPerformanceResponse};
use coc_api::Message;
use coc_base::service_owner::ServiceOwners;
use coc_base::store_owner::StoreOwners;
use coc_native_core::sqlite::{Database, Parameters, Value as SqliteValue};
use coc_native_core::store::process_ops::insert_process_json;
use coc_native_core::store::turn_performance::{
    ensure_turn_performance_table, record_turn, TurnPerformanceRecord,
};
use coc_server::live_config::LiveConfig;
use coc_server::pairings::PhonePairings;
use coc_server::rpc::Upstream;
use coc_server::services::{self, Answer, Code, Codec, Registry};
use coc_server::stores::Stores;
use common::{Answers, Front};
use hyper::header::HeaderValue;
use serde_json::{json, Value};

const USAGE: &str = "coc.v1.ServerService/ListTokenUsage";
const PERFORMANCE: &str = "coc.v1.ServerService/ListTurnPerformance";
const RESTART: &str = "coc.v1.ServerService/RestartServer";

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

fn add_usage_turn(
    database: &Database,
    process_id: &str,
    turn_index: i64,
    timestamp: &str,
    usage: Value,
    model: Option<&str>,
) {
    database
        .prepare(
            "INSERT INTO conversation_turns (process_id, turn_index, role, content, timestamp, token_usage, model, provider) \
             VALUES (?, ?, 'assistant', '', ?, ?, ?, 'copilot')",
        )
        .run(&Parameters::Positional(vec![
            SqliteValue::Text(process_id.to_owned()),
            SqliteValue::Integer(turn_index),
            SqliteValue::Text(timestamp.to_owned()),
            SqliteValue::Text(usage.to_string()),
            model.map(|model| SqliteValue::Text(model.to_owned())).unwrap_or(SqliteValue::Null),
        ]))
        .unwrap();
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

#[test]
fn its_own_methods_need_stores_but_no_switch() {
    let stores = ["COC_STORE_OWNER_SQLITE", "COC_STORE_OWNER_SETTINGS"];
    let owned = |key: &str| stores.contains(&key).then(|| "server".to_owned());
    let stores = Stores::for_owners(&StoreOwners::from_env(owned).unwrap());
    assert_eq!(registry(&stores, "node").methods(), services::ONLY_HERE);
}

#[tokio::test]
async fn left_to_node_without_the_switch_the_store_or_an_open_database() {
    let stores = chat_stores();
    assert!(registry(&stores, "node").handler(USAGE).is_none());
    // The chat database stays in Node.
    assert!(registry(&Stores::default(), "server").handler(USAGE).is_none());
    let registry = registry(&stores, "server");
    let mut switched = registry.methods();
    switched.retain(|method| !services::ONLY_HERE.contains(method));
    assert_eq!(switched, [USAGE, PERFORMANCE, RESTART], "every other method is Node's");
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
async fn attributes_usage_by_turn_date_and_model_and_keeps_chat_total_remainder() {
    let stores = chat_stores();
    let registry = registry(&stores, "server");
    let (_data, node) = open(&stores).await;
    let usage = |input: i64, output: i64| {
        json!({
            "inputTokens": input, "outputTokens": output, "cacheReadTokens": 0, "cacheWriteTokens": 0,
            "totalTokens": input + output, "turnCount": 1,
        })
    };
    add_chat(
        &node,
        "switching",
        json!("2026-12-11T07:30:00Z"),
        json!({ "model": "gpt-5.5" }),
        json!({
            "inputTokens": 50, "outputTokens": 5, "cacheReadTokens": 0, "cacheWriteTokens": 0,
            "totalTokens": 55, "turnCount": 4,
        }),
    );
    add_usage_turn(&node, "switching", 0, "2026-12-11T07:30:00Z", usage(10, 1), Some("gpt-5.5"));
    add_usage_turn(
        &node,
        "switching",
        1,
        "2026-12-11T08:30:00Z",
        usage(20, 2),
        Some("claude-sonnet-4.6"),
    );
    add_usage_turn(&node, "switching", 2, "2026-12-13T07:30:00Z", usage(10, 1), None);

    let answer = text(ask(&registry, USAGE, json!({ "timeZone": "America/Los_Angeles" })).await);
    let value: Value = serde_json::from_str(&answer).unwrap();
    let days = value["days"].as_array().unwrap();
    assert_eq!(
        days.iter().map(|day| day["date"].as_str().unwrap()).collect::<Vec<_>>(),
        ["2026-12-12", "2026-12-11", "2026-12-10"]
    );
    assert_eq!(days[0]["byModel"]["gpt-5.5"]["inputTokens"], "10");
    assert_eq!(days[1]["byModel"]["claude-sonnet-4.6"]["inputTokens"], "20");
    assert_eq!(days[2]["byModel"]["gpt-5.5"]["inputTokens"], "20");
    assert_eq!(
        days.iter()
            .map(|day| day["total"]["inputTokens"].as_str().unwrap().parse::<i64>().unwrap())
            .sum::<i64>(),
        50
    );
    assert_eq!(
        days.iter()
            .map(|day| day["total"]["totalTokens"].as_str().unwrap().parse::<i64>().unwrap())
            .sum::<i64>(),
        55
    );
    assert_eq!(days[2]["total"]["turnCount"], 2);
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

/// The mode, the server's own port and the pairing port of a QR code.
fn qr(created: &Value) -> Value {
    let text = created["qrText"].as_str().unwrap().strip_prefix("coc-pair:").unwrap();
    serde_json::from_slice(&BASE64_URL_SAFE_NO_PAD.decode(text).unwrap()).unwrap()
}

struct Pairing {
    front: Front,
    dir: tempfile::TempDir,
}

impl Pairing {
    /// A front that owns the pairings, with windows of `window_ms` and Node's `door`.
    async fn start(window_ms: u64, door: Value) -> Pairing {
        let front = Front::with_pairings(PhonePairings::default(), door).await;
        let pairing = Pairing { front, dir: tempfile::tempdir().unwrap() };
        std::fs::write(pairing.keys_file(), "ssh-ed25519 AAAA coc-pairing-pair-old\nmine\n")
            .unwrap();
        let options = json!({
            "dataDir": pairing.dir.path().join("data"), "authorizedKeysPath": pairing.keys_file(),
            "hostKeyDir": pairing.dir.path(), "windowMs": window_ms,
        });
        let opened = pairing.front.store("pairings/open", options.clone()).await;
        assert_eq!(opened, json!({ "result": null }));
        // Node restarted within the same front, and another data directory.
        let again = pairing.front.store("pairings/open", options.clone()).await;
        assert_eq!(again, json!({ "result": null }));
        let mut other = options;
        other["dataDir"] = "/elsewhere".into();
        let refused = pairing.front.store("pairings/open", other).await;
        assert_eq!(refused["error"]["code"], "invalid_argument");
        assert_eq!(pairing.keys(), ["mine"], "a crashed run's one-time key goes at start");
        pairing
    }

    /// A phone's call that Node's gate let in: the answer, or its code and message.
    async fn call(&self, method: &str, request: Value) -> Value {
        let body = json!({ "method": method, "request": request.to_string() });
        let answer = self.front.store("pairings/call", body).await["result"].take();
        answer.as_str().map_or(answer.clone(), |text| serde_json::from_str(text).unwrap())
    }

    fn keys_file(&self) -> std::path::PathBuf {
        self.dir.path().join("authorized_keys")
    }

    fn keys(&self) -> Vec<String> {
        let text = std::fs::read_to_string(self.keys_file()).unwrap();
        text.lines().map(str::to_owned).collect()
    }

    /// The names of the queries and events Node got.
    fn node_got(&self) -> Vec<String> {
        let got = self.front.node_got();
        got.iter().map(|(path, _)| path.rsplit('/').next().unwrap().to_owned()).collect()
    }
}

/// A time as text: Connect JSON leaves out milliseconds that are zero.
fn instant(time: &Value) -> chrono::DateTime<chrono::FixedOffset> {
    chrono::DateTime::parse_from_rfc3339(time.as_str().unwrap()).unwrap()
}

fn door() -> Value {
    json!({ "serverName": "box", "serverIdentity": "id-1", "port": 4000, "user": "dev", "pairingPort": 4567 })
}

#[tokio::test]
async fn pairs_over_ssh_with_a_key_that_reaches_only_the_pairing_port() {
    let pairing = Pairing::start(60_000, door()).await;
    let ssh = json!({ "mode": "PAIRING_MODE_SSH", "sshHost": " box.example.com " });
    let created = pairing.front.rpc("ServerService/CreatePairing", ssh).await;
    let payload = qr(&created);
    assert_eq!(payload["serverName"], "box");
    assert_eq!(instant(&payload["expiresAt"]), instant(&created["expiresAt"]));
    let connection = &payload["ssh"];
    assert_eq!(connection["host"], "box.example.com");
    assert_eq!(connection["port"], 22);
    assert_eq!(connection["user"], "dev");
    assert_eq!(connection["remotePort"], 4000);
    assert_eq!(connection["pairingPort"], 4567);
    assert!(pairing.keys()[1].contains(r#"permitopen="127.0.0.1:4567""#), "{:?}", pairing.keys());
    assert_eq!(pairing.node_got(), ["pairing-door"]);

    // Node hands on what the phone sends.
    let secret = &payload["pairingSecret"];
    let bad_key = json!({ "pairingSecret": secret, "name": "p", "publicKey": "ssh-rsa AAAA" });
    let refused = pairing.call("CreateDevice", bad_key).await;
    assert_eq!(refused["code"], "invalid_argument");
    // The window is still there, and so is the way in.
    assert_eq!(pairing.node_got(), ["pairing-door"]);

    let id = &created["pairingId"];
    let ended = pairing.front.rpc("ServerService/DeletePairing", json!({ "pairingId": id })).await;
    assert_eq!(ended, json!({}));
    assert_eq!(pairing.keys(), ["mine"]);
    assert_eq!(pairing.node_got(), ["pairing-idle"]);
    let late = json!({ "pairingSecret": secret, "name": "p", "publicKey": "ssh-rsa AAAA" });
    assert_eq!(pairing.call("CreateDevice", late).await["code"], "permission_denied");
    assert_eq!(pairing.node_got(), [""; 0], "no way in opens for a wrong secret");
}

#[tokio::test]
async fn registers_lists_and_deletes_a_phone() {
    let mut door = door();
    door["url"] = "http://100.64.0.1:4000".into();
    let pairing = Pairing::start(60_000, door).await;
    let none = pairing.front.rpc("ServerService/ListDevices", json!({})).await;
    assert_eq!(none, json!({}));
    let tailscale = json!({ "mode": "PAIRING_MODE_TAILSCALE" });
    let created = pairing.front.rpc("ServerService/CreatePairing", tailscale).await;
    let payload = qr(&created);
    assert_eq!(payload["tailscale"]["url"], "http://100.64.0.1:4000");
    pairing.node_got();
    let phone = json!({ "pairingSecret": payload["pairingSecret"], "name": " iPhone " });
    let claimed = pairing.call("CreateDevice", phone.clone()).await;
    assert!(claimed["deviceSecret"].is_string() && claimed.get("tunnelToken").is_none());
    assert_eq!(pairing.node_got(), ["pairing-door", "pairing-idle"]);
    // The secret works once, here as through Node.
    let again = pairing.front.rpc("ServerService/CreateDevice", phone).await;
    assert_eq!(again["code"], "permission_denied");

    let listed = pairing.front.rpc("ServerService/ListDevices", json!({})).await;
    let device = &listed["devices"][0];
    assert_eq!(device["name"], "iPhone");
    assert_eq!(device["mode"], "PAIRING_MODE_TAILSCALE");
    assert_eq!(instant(&device["pairedAt"]), instant(&claimed["device"]["pairedAt"]));
    // Only a Dev Tunnel phone gets a token.
    let renew = json!({ "deviceId": device["id"], "deviceSecret": claimed["deviceSecret"] });
    let unknown = json!({ "code": "permission_denied", "message": "unknown device" });
    assert_eq!(pairing.call("RenewTunnelAccess", renew.clone()).await, unknown);
    assert_eq!(pairing.front.rpc("ServerService/RenewTunnelAccess", renew).await, unknown);
    assert_eq!(pairing.node_got(), [""; 0]);
    // Nothing but a phone's own calls is handed on.
    let other = json!({ "method": "DeleteDevice", "request": "{}" });
    let other = pairing.front.store("pairings/call", other).await;
    assert_eq!(other["error"]["code"], "invalid_argument");

    let id = json!({ "id": device["id"] });
    assert_eq!(pairing.front.rpc("ServerService/DeleteDevice", id.clone()).await, json!({}));
    let gone = pairing.front.rpc("ServerService/DeleteDevice", id).await;
    assert_eq!(gone["code"], "not_found");
}

#[tokio::test]
async fn an_expired_window_loses_its_key_although_nobody_calls() {
    let pairing = Pairing::start(200, door()).await;
    let ssh = json!({ "mode": "PAIRING_MODE_SSH", "sshHost": "box" });
    pairing.front.rpc("ServerService/CreatePairing", ssh).await;
    assert_eq!(pairing.keys().len(), 2);
    for _ in 0..100 {
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        if pairing.keys().len() == 1 {
            break;
        }
    }
    assert_eq!(pairing.keys(), ["mine"]);
}

#[tokio::test]
async fn refuses_what_it_cannot_pair() {
    let mut no_way_in = door();
    no_way_in["error"] = "No Tailscale address".into();
    let pairing = Pairing::start(60_000, no_way_in).await;
    let create = |body: Value| pairing.front.rpc("ServerService/CreatePairing", body);
    assert_eq!(create(json!({})).await["message"], "mode is required");
    let no_host = create(json!({ "mode": "PAIRING_MODE_SSH", "sshHost": " " })).await;
    assert_eq!(no_host["message"], "ssh_host is required");
    let refused = create(json!({ "mode": "PAIRING_MODE_TAILSCALE" })).await;
    assert_eq!(
        refused,
        json!({ "code": "failed_precondition", "message": "No Tailscale address" })
    );
    let open = pairing.front.store("pairings/has-open-windows", json!({})).await;
    assert_eq!(open, json!({ "result": { "value": false } }));
}

#[tokio::test]
async fn a_restart_without_a_serve_loop_is_node_s_to_do() {
    let answers = Answers::from([("restart", json!({}).into())]);
    let front = Front::start_with("SERVER_SERVICE", Stores::default(), answers, None).await;
    assert_eq!(front.rpc("ServerService/RestartServer", json!({})).await, json!({}));
    let asked: Vec<String> = front.node_got().into_iter().map(|(path, _)| path).collect();
    assert!(asked.iter().any(|path| path.ends_with("/query/restart")), "{asked:?}");
}

#[tokio::test]
async fn a_wipe_waits_for_node_and_deletes_nothing_without_it() {
    const WIPE: &str = "ServerService/WipeData";
    let outer = tempfile::tempdir().unwrap();
    let dir = outer.path().join("data");
    std::fs::create_dir(&dir).unwrap();
    let live = LiveConfig::default();
    live.open(dir.join("config.yaml").to_str().unwrap(), None).unwrap();
    let owned = |key: &str| {
        ["COC_STORE_OWNER_SQLITE", "COC_STORE_OWNER_SCHEDULES"]
            .contains(&key)
            .then(|| "server".to_owned())
    };
    let owned = Stores::for_owners(&StoreOwners::from_env(owned).unwrap());
    let stores = Stores { settings: Some(live), ..owned };
    let answers = Answers::from([("wipe-begin", json!({}).into()), ("wipe-end", json!({}).into())]);
    let front = Front::start_with("SERVER_SERVICE", stores, answers, None).await;
    assert_eq!(front.rpc(WIPE, json!({})).await["code"], "internal", "the chats are not open");
    front.store("sqlite/open", json!({ "dataDir": dir })).await;

    let [backup, kept, outside] =
        [dir.join("processes.db.before-rust"), dir.join("config.yaml"), outer.path().join("a")];
    for file in [&backup, &kept, &outside] {
        std::fs::write(file, "x: 1").unwrap();
    }
    front.set_node_down(true);
    let refused = front.rpc(WIPE, json!({})).await;
    assert_eq!(refused["code"], "internal", "{refused}");
    assert!(backup.exists(), "nothing is deleted while Node may still write");
    front.set_node_down(false);
    front.node_got();

    let deleted = front.rpc(WIPE, json!({})).await["deleted"].take();
    assert_eq!((&deleted["errors"], &deleted["preservedFiles"]), (&Value::Null, &json!([kept])));
    assert_eq!((backup.exists(), kept.exists(), outside.exists()), (false, true, true));
    let told = front.node_got().into_iter().filter(|(path, _)| path.contains("/query/wipe-"));
    let told: Vec<String> = told.map(|(_, body)| body).collect();
    assert_eq!(told, ["{}", r#"{"wiped":true}"#]);
}
