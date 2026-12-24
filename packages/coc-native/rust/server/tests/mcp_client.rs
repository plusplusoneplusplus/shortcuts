//! The MCP scopes of `mcp_client.rs` on the internal channel, with a plain
//! `node` process for the server (skipped when `node` is missing). What a
//! scope does with real servers is checked by coc's
//! `rust-front-mcp-client.conformance.test.ts`.

use std::process::Command;
use std::time::Duration;

use bytes::Bytes;
use coc_server::internal::{self, Registry, Secret};
use coc_server::mcp_client::McpClients;
use http_body_util::{BodyExt, Full};
use hyper::body::Incoming;
use hyper::{Request, Response};
use hyper_util::rt::TokioIo;
use serde_json::{json, Value};
use tokio::net::TcpStream;
use tokio::sync::watch;

const WAIT: Duration = Duration::from_secs(20);

/// Answers everything but `slow`, and notes when it is cancelled and when it
/// ends.
const SERVER: &str = r#"
const fs = require('fs');
const lines = require('readline').createInterface({ input: process.stdin });
lines.on('close', () => { fs.writeFileSync('ended', process.env.MCP_TEST); process.exit(); });
lines.on('line', line => {
    const { id, method, params } = JSON.parse(line);
    const say = result => console.log(JSON.stringify({ jsonrpc: '2.0', id, result }));
    if (method === 'initialize') say({ protocolVersion: params.protocolVersion, capabilities: {}, serverInfo: { name: 's', version: '1' } });
    if (method === 'tools/list') say({ tools: ['fast', 'slow'].map(name => ({ name, inputSchema: { type: 'object' } })) });
    if (method === 'tools/call' && params.name === 'fast') say({ content: [{ type: 'text', text: JSON.stringify(params.arguments) }] });
    if (method === 'tools/call' && params.name === 'slow') fs.writeFileSync('called', '1');
    if (method === 'notifications/cancelled') fs.writeFileSync('cancelled', params.reason);
});
"#;

async fn send(addr: std::net::SocketAddr, op: &str, body: Value) -> Response<Incoming> {
    let stream = TcpStream::connect(addr).await.unwrap();
    let (mut sender, conn) =
        hyper::client::conn::http1::handshake(TokioIo::new(stream)).await.unwrap();
    tokio::spawn(conn);
    let req = Request::post(format!("/__coc_internal/v1/store/mcp_client/{op}"))
        .header("host", addr.to_string())
        .header("content-type", "application/json")
        .header("x-coc-front", "s")
        .body(Full::new(Bytes::from(body.to_string())))
        .unwrap();
    sender.send_request(req).await.unwrap()
}

async fn answer(addr: std::net::SocketAddr, op: &str, body: Value) -> Value {
    let body = send(addr, op, body).await.into_body().collect().await.unwrap().to_bytes();
    serde_json::from_slice(&body).unwrap()
}

async fn written(file: std::path::PathBuf) -> String {
    let read = async {
        loop {
            match std::fs::read_to_string(&file) {
                Ok(text) if !text.is_empty() => return text,
                _ => tokio::time::sleep(Duration::from_millis(20)).await,
            }
        }
    };
    tokio::time::timeout(WAIT, read).await.unwrap_or_else(|_| panic!("no {}", file.display()))
}

#[tokio::test]
async fn requests_and_servers_end_with_their_streams() {
    if !Command::new("node").arg("--version").output().is_ok_and(|o| o.status.success()) {
        eprintln!("skipped: node not found");
        return;
    }
    let mut registry = Registry::default();
    let clients = McpClients::default();
    clients.register(&mut registry);
    let listener = internal::bind_loopback().await.unwrap();
    let addr = listener.local_addr().unwrap();
    let (listening, _) = watch::channel(None);
    tokio::spawn(internal::serve(listener, Secret::new("s"), registry, listening));

    let dir = tempfile::tempdir().unwrap();
    let open = |scope: &str| {
        json!({
            "scope": scope, "connectTimeoutMs": 15000, "completeResults": false,
            "excluded": ["s/hidden"],
            "tokenCache": dir.path().join("none"),
            "servers": [{
                "name": "s", "type": "stdio", "command": "node", "args": ["-e", SERVER],
                "env": { "MCP_TEST": scope }, "cwd": dir.path(),
            }],
        })
    };
    let call = |scope: &str, tool: &str| json!({ "scope": scope, "server": "s", "tool": tool, "args": r#"{"b":1,"a":2}"# });
    let mut lines = send(addr, "open", open("one")).await;
    lines.body_mut().frame().await.unwrap().unwrap();
    assert_eq!(
        answer(addr, "call", call("one", "fast")).await,
        json!({ "text": r#"{"b":1,"a":2}"# })
    );
    assert_eq!(
        answer(addr, "call", call("one", "no")).await,
        json!({ "error": "unknown-tool: s/no" })
    );

    let slow = send(addr, "call", call("one", "slow")).await;
    written(dir.path().join("called")).await;
    drop(slow);
    let reason = written(dir.path().join("cancelled")).await;
    assert_eq!(reason, "AbortError: This operation was aborted");

    drop(lines);
    assert_eq!(written(dir.path().join("ended")).await, "one");
    assert_eq!(send(addr, "call", call("one", "fast")).await.status(), 400);

    // `close` and this process stopping end the servers before they return.
    for stop in [false, true] {
        std::fs::remove_file(dir.path().join("ended")).unwrap();
        let mut lines = send(addr, "open", open("two")).await;
        lines.body_mut().frame().await.unwrap().unwrap();
        answer(addr, "call", call("two", "fast")).await;
        if stop {
            clients.stop().await;
        } else {
            assert_eq!(
                answer(addr, "close", json!({ "scope": "two" })).await,
                json!({ "text": "" })
            );
        }
        assert_eq!(std::fs::read_to_string(dir.path().join("ended")).unwrap(), "two");
        drop(lines);
    }
}
