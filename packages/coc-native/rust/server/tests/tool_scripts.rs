//! The scripts of `tool_scripts.rs` on the internal channel (skipped when
//! `node` is missing). What a script can do is checked by coc's
//! `rust-front-tool-scripts.conformance.test.ts`.

use std::process::Command;
use std::time::Duration;

use bytes::Bytes;
use coc_server::internal::{self, Registry, Secret};
use coc_server::tool_scripts::ToolScripts;
use http_body_util::{BodyExt, Full};
use hyper::body::Incoming;
use hyper::{Request, Response};
use hyper_util::rt::TokioIo;
use serde_json::{json, Value};
use tokio::net::TcpStream;
use tokio::sync::watch;

const WAIT: Duration = Duration::from_secs(20);

async fn send(addr: std::net::SocketAddr, op: &str, body: Value) -> Response<Incoming> {
    let stream = TcpStream::connect(addr).await.unwrap();
    let (mut sender, conn) =
        hyper::client::conn::http1::handshake(TokioIo::new(stream)).await.unwrap();
    tokio::spawn(conn);
    let req = Request::post(format!("/__coc_internal/v1/store/tool_scripts/{op}"))
        .header("host", addr.to_string())
        .header("content-type", "application/json")
        .header("x-coc-front", "s")
        .body(Full::new(Bytes::from(body.to_string())))
        .unwrap();
    sender.send_request(req).await.unwrap()
}

/// Reads the stream up to its next line of `kind`.
async fn until(res: &mut Response<Incoming>, kind: &str) -> Value {
    let read = async {
        loop {
            let frame = res.body_mut().frame().await.expect("the stream goes on").unwrap();
            // The server sends each line as a chunk of its own.
            let line: Value = serde_json::from_slice(frame.data_ref().unwrap()).unwrap();
            if line["kind"] == kind {
                return line;
            }
        }
    };
    tokio::time::timeout(WAIT, read).await.expect("a line in time")
}

fn script(run: &str, code: &str) -> Value {
    json!({
        "run": run, "code": code, "node": "node", "env": {}, "tools": ["ask"], "callId": "c",
        "depth": 1, "requireJsonResult": false, "allowNested": true,
    })
}

fn payload(done: &Value) -> Value {
    serde_json::from_str(done["text"].as_str().unwrap()).unwrap()
}

#[tokio::test]
async fn a_script_asks_node_for_its_tools_and_ends_when_told() {
    if !Command::new("node").arg("--version").output().is_ok_and(|o| o.status.success()) {
        eprintln!("skipped: node not found");
        return;
    }
    let scripts = ToolScripts::default();
    let mut registry = Registry::default();
    scripts.register(&mut registry);
    let listener = internal::bind_loopback().await.unwrap();
    let addr = listener.local_addr().unwrap();
    let (listening, _) = watch::channel(None);
    tokio::spawn(internal::serve(listener, Secret::new("s"), registry, listening));

    let code = "tools.ask({ n: 0 }); return await tools.ask({ n: 1 });";
    let mut lines = send(addr, "run", script("one", code)).await;
    let left = until(&mut lines, "call").await;
    let call = until(&mut lines, "call").await;
    assert_eq!((&call["name"], &call["text"]), (&json!("ask"), &json!(r#"{"n":1}"#)));
    let answer = json!({ "run": "one", "id": call["id"], "text": "[7]" });
    assert_eq!(send(addr, "answer", answer).await.status(), 200);
    assert_eq!(until(&mut lines, "drop").await["id"], left["id"]);
    let done = until(&mut lines, "done").await;
    assert_eq!(done["ok"], json!(true));
    assert_eq!(payload(&done)["result"], json!([7]));

    let busy = "console.log('in'); while (true) {}";
    let mut lines = send(addr, "run", script("two", busy)).await;
    until(&mut lines, "started").await;
    assert_ne!(send(addr, "run", script("two", busy)).await.status(), 200);
    send(addr, "cancel", json!({ "run": "two" })).await;
    let done = until(&mut lines, "done").await;
    assert_eq!(payload(&done)["error"]["code"], json!("ABORTED"));

    // Node going away ends its script, which frees the name.
    let mut lines = send(addr, "run", script("three", busy)).await;
    until(&mut lines, "started").await;
    drop(lines);
    let again = async {
        loop {
            let lines = send(addr, "run", script("three", busy)).await;
            if lines.status() == 200 {
                return lines;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    };
    let mut lines = tokio::time::timeout(WAIT, again).await.expect("the script ended");
    until(&mut lines, "started").await;
    tokio::time::timeout(WAIT, scripts.stop()).await.expect("every script ended");
    assert_eq!(until(&mut lines, "done").await["ok"], json!(false));
}
