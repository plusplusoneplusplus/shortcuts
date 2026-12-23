//! Freehand's model list and session journal, read in coc-server for Node
//! (`freehand.rs`), over the internal channel.

use std::fs;

use bytes::Bytes;
use coc_server::freehand;
use coc_server::internal::{self, Registry, Secret};
use http_body_util::{BodyExt, Full};
use hyper::Request;
use hyper_util::rt::TokioIo;
use serde_json::{json, Value};
use tokio::net::TcpStream;
use tokio::sync::watch;

async fn serve() -> std::net::SocketAddr {
    let mut registry = Registry::default();
    freehand::register(&mut registry);
    let listener = internal::bind_loopback().await.unwrap();
    let addr = listener.local_addr().unwrap();
    let (listening, _) = watch::channel(None);
    tokio::spawn(internal::serve(listener, Secret::new("s"), registry, listening));
    addr
}

async fn call(addr: std::net::SocketAddr, op: &str, body: Value) -> Value {
    let stream = TcpStream::connect(addr).await.unwrap();
    let (mut sender, conn) =
        hyper::client::conn::http1::handshake(TokioIo::new(stream)).await.unwrap();
    tokio::spawn(conn);
    let req = Request::post(format!("/__coc_internal/v1/store/freehand/{op}"))
        .header("host", addr.to_string())
        .header("content-type", "application/json")
        .header("x-coc-front", "s")
        .body(Full::new(Bytes::from(body.to_string())))
        .unwrap();
    let res = sender.send_request(req).await.unwrap();
    serde_json::from_slice(&res.into_body().collect().await.unwrap().to_bytes()).unwrap()
}

#[tokio::test]
async fn reads_what_a_session_journal_gains_during_a_turn() {
    let addr = serve().await;
    let home = std::env::temp_dir().join(format!("coc-freehand-{}", std::process::id()));
    let log = home.join("sessions").join("s1").join("log");
    fs::create_dir_all(&log).unwrap();
    let journal = log.join("journal.jsonl");
    let before = "{\"kind\":\"model_call\",\"input_tokens\":9}\n";
    fs::write(&journal, before).unwrap();

    let session = json!({ "home": home, "sessionId": "s1" });
    let start = call(addr, "journal_open", session).await["result"].clone();
    assert_eq!(start, json!(before.len()));
    let slice = json!({ "home": home, "sessionId": "s1", "start": start, "tokenLimit": 100 });
    assert_eq!(call(addr, "usage", slice.clone()).await, json!({ "result": null }));
    assert_eq!(call(addr, "compactions", slice.clone()).await, json!({ "result": [] }));

    let turn = "{\"kind\":\"model_call\",\"input_tokens\":10,\"output_tokens\":2}\n\
                {\"kind\":\"compaction_failed\",\"error\":\"full\"}\n";
    fs::write(&journal, format!("{before}{turn}")).unwrap();
    let usage = call(addr, "usage", slice.clone()).await;
    let compactions = call(addr, "compactions", slice).await;
    fs::remove_dir_all(&home).unwrap();
    assert_eq!(
        usage["result"],
        json!({
            "inputTokens": 10.0, "outputTokens": 2.0, "cacheReadTokens": 0.0, "cacheWriteTokens": 0.0,
            "totalTokens": 12.0, "turnCount": 1.0, "tokenLimit": 100.0, "currentTokens": 12.0
        })
    );
    let offset = turn.find('\n').unwrap() + 1;
    assert_eq!(
        compactions["result"],
        json!([{ "offset": offset, "completed": false, "trigger": "other", "error": "full" }])
    );
}

#[tokio::test]
async fn a_session_without_a_journal_starts_at_0_and_a_bad_id_has_none() {
    let addr = serve().await;
    let open = |id: &str| json!({ "home": "/no/such/home", "sessionId": id });
    assert_eq!(call(addr, "journal_open", open("new")).await, json!({ "result": 0 }));
    assert_eq!(call(addr, "journal_open", open("../etc")).await, json!({ "result": null }));
    let bad = call(addr, "usage", open("new")).await;
    assert_eq!(bad["error"]["code"], "invalid_argument");
}

#[tokio::test]
async fn a_freehand_that_cannot_run_answers_why() {
    let addr = serve().await;
    let launch = json!({ "command": "coc-no-such-freehand", "args": ["models"] });
    let answer = call(addr, "models", launch).await;
    assert_eq!(answer, json!({ "result": { "error": "spawn coc-no-such-freehand ENOENT" } }));
}
