//! Canvas extensions run in coc-server for Node (`canvas_extensions.rs`): the
//! life of a host on the internal channel, with a plain `node` process for the
//! extension (skipped when `node` is missing). What a real extension does is
//! checked by coc's `rust-front-canvas-extensions.conformance.test.ts`.

use std::path::Path;
use std::process::Command;
use std::time::Duration;

use bytes::Bytes;
use coc_server::canvas_extensions::CanvasExtensions;
use coc_server::internal::{self, Registry, Secret};
use http_body_util::{BodyExt, Full};
use hyper::body::Incoming;
use hyper::{Request, Response};
use hyper_util::rt::TokioIo;
use serde_json::{json, Value};
use tokio::net::TcpStream;
use tokio::sync::watch;

const WAIT: Duration = Duration::from_secs(20);

fn has_node() -> bool {
    let found = Command::new("node").arg("--version").output().is_ok_and(|o| o.status.success());
    if !found {
        eprintln!("skipped: node not found");
    }
    found
}

struct Channel {
    addr: std::net::SocketAddr,
    extensions: CanvasExtensions,
}

async fn channel() -> Channel {
    let extensions = CanvasExtensions::default();
    let mut registry = Registry::default();
    extensions.register(&mut registry);
    let listener = internal::bind_loopback().await.unwrap();
    let addr = listener.local_addr().unwrap();
    let (listening, _) = watch::channel(None);
    tokio::spawn(internal::serve(listener, Secret::new("s"), registry, listening));
    Channel { addr, extensions }
}

impl Channel {
    async fn send(&self, op: &str, body: Value) -> Response<Incoming> {
        let stream = TcpStream::connect(self.addr).await.unwrap();
        let (mut sender, conn) =
            hyper::client::conn::http1::handshake(TokioIo::new(stream)).await.unwrap();
        tokio::spawn(conn);
        let req = Request::post(format!("/__coc_internal/v1/store/canvas_extensions/{op}"))
            .header("host", self.addr.to_string())
            .header("content-type", "application/json")
            .header("x-coc-front", "s")
            .body(Full::new(Bytes::from(body.to_string())))
            .unwrap();
        sender.send_request(req).await.unwrap()
    }

    async fn tell(&self, host: &str, commands: Value) -> Value {
        let res = self.send("tell", json!({ "host": host, "commands": commands })).await;
        let bytes = res.into_body().collect().await.unwrap().to_bytes();
        serde_json::from_slice::<Value>(&bytes).unwrap()["result"].take()
    }
}

/// Reads the stream until a line of `kind`.
async fn until(res: &mut Response<Incoming>, kind: &str) -> Value {
    let mut text = String::new();
    let read = async {
        loop {
            let found = text
                .split_inclusive('\n')
                .filter(|line| line.ends_with('\n'))
                .map(|line| serde_json::from_str::<Value>(line).unwrap())
                .find(|line| line["kind"] == kind);
            if let Some(line) = found {
                return line;
            }
            let frame = res.body_mut().frame().await.expect("the stream goes on").unwrap();
            text.push_str(&String::from_utf8_lossy(frame.data_ref().unwrap()));
        }
    };
    tokio::time::timeout(WAIT, read).await.expect("a line in time")
}

/// Starts `script` in the place of an extension.
fn run(host: &str, dir: &Path, script: &str) -> Value {
    json!({
        "host": host, "command": "node", "args": ["-e", script], "env": [["CANVAS_TEST", "set"]],
        "cwd": dir, "workspaceId": "ws", "processId": "chat", "dataDir": dir.join("data"),
        "extensionKey": "ws:test", "extensionPath": dir.join("extension.mjs"),
        "generatedId": null, "protocolVersion": 3, "timeoutMs": 15000, "callbacks": [],
    })
}

/// Touches `beat` as long as it lives.
const BEATS: &str = "setInterval(() => require('fs').writeFileSync('beat', process.env.CANVAS_TEST + Date.now()), 20)";

async fn beat(dir: &Path) -> String {
    let deadline = tokio::time::Instant::now() + WAIT;
    loop {
        match std::fs::read_to_string(dir.join("beat")) {
            Ok(text) if !text.is_empty() => return text,
            _ => assert!(tokio::time::Instant::now() < deadline, "the extension never ran"),
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
}

/// Waits until the extension stopped touching its file.
async fn dead(dir: &Path) {
    let deadline = tokio::time::Instant::now() + WAIT;
    loop {
        let before = std::fs::read_to_string(dir.join("beat")).unwrap();
        tokio::time::sleep(Duration::from_millis(500)).await;
        if std::fs::read_to_string(dir.join("beat")).unwrap() == before {
            return;
        }
        assert!(tokio::time::Instant::now() < deadline, "the extension still runs");
    }
}

#[tokio::test]
async fn an_extension_ends_with_its_stream() {
    if !has_node() {
        return;
    }
    let dir = tempfile::tempdir().unwrap();
    let channel = channel().await;
    assert_eq!(channel.tell("h1", json!([])).await, json!(false));
    let mut lines = channel.send("run", run("h1", dir.path(), BEATS)).await;
    until(&mut lines, "started").await;
    assert_eq!(channel.tell("h1", json!([{ "do": "cancelScripts" }])).await, json!(true));
    assert!(beat(dir.path()).await.starts_with("set"));
    // The id is taken while it runs.
    let again = channel.send("run", run("h1", dir.path(), BEATS)).await;
    assert_ne!(again.status(), 200);

    drop(lines);
    dead(dir.path()).await;
    let gone = async {
        while channel.tell("h1", json!([])).await == json!(true) {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    };
    tokio::time::timeout(WAIT, gone).await.expect("the host is forgotten");
}

#[tokio::test]
async fn an_extension_that_exits_fails_its_start() {
    if !has_node() {
        return;
    }
    let dir = tempfile::tempdir().unwrap();
    let channel = channel().await;
    let mut lines = channel.send("run", run("h1", dir.path(), "process.exit(3)")).await;
    let failed = until(&mut lines, "startFailed").await;
    assert!(!failed["error"].as_str().unwrap().is_empty());
}

#[tokio::test]
async fn stopping_ends_every_extension() {
    if !has_node() {
        return;
    }
    let dirs = [tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap()];
    let channel = channel().await;
    let mut streams = Vec::new();
    for (index, dir) in dirs.iter().enumerate() {
        streams.push(channel.send("run", run(&format!("h{index}"), dir.path(), BEATS)).await);
        beat(dir.path()).await;
    }
    channel.extensions.stop().await;
    for dir in &dirs {
        dead(dir.path()).await;
    }
    assert_eq!(channel.tell("h0", json!([])).await, json!(false));
}
