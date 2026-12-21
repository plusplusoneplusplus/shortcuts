//! The Copilot CLI connection: `Content-Length` framing both ways, against
//! a scripted CLI (`fixtures/copilot/fake-cli.cjs`) that frames like
//! `vscode-jsonrpc`. Without `node` on `PATH` the process tests are skipped.

use std::path::{Path, PathBuf};
use std::sync::mpsc::{self, Receiver};
use std::time::Duration;

use coc_native_core::copilot::{
    CopilotCallError, CopilotConnection, CopilotEvent, CopilotSpawnOptions, HEADLESS_ARGS,
};
use coc_native_core::jsonrpc_stdio::wire::{ContentLengthSplitter, Framing, RpcError};
use coc_native_core::jsonrpc_stdio::Event;
use serde_json::{json, Value};

fn node_available() -> bool {
    std::process::Command::new("node").arg("--version").output().is_ok_and(|o| o.status.success())
}

fn fake_cli() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/copilot/fake-cli.cjs")
}

struct Cli {
    connection: CopilotConnection,
    events: Receiver<CopilotEvent>,
}

impl Cli {
    fn start() -> Option<Self> {
        if !node_available() {
            eprintln!("node not on PATH; skipping");
            return None;
        }
        let (sender, events) = mpsc::channel();
        let mut args = vec![fake_cli().to_string_lossy().into_owned()];
        args.extend(HEADLESS_ARGS.iter().map(|a| a.to_string()));
        let options = CopilotSpawnOptions { command: "node".into(), args, ..Default::default() };
        let connection = CopilotConnection::spawn(&options, move |batch| {
            for event in batch {
                let _ = sender.send(event);
            }
        })
        .unwrap();
        Some(Self { connection, events })
    }

    fn next(&self) -> CopilotEvent {
        self.events.recv_timeout(Duration::from_secs(10)).expect("an event from the CLI")
    }

    /// Send `method` and wait for its response, skipping other events.
    fn call(&self, method: &str, params: Option<&str>) -> Result<Value, RpcError> {
        let id = self.connection.request(method, params).unwrap();
        loop {
            if let Event::Response { id: got, outcome } = self.next() {
                assert_eq!(got, id);
                return outcome.map(|text| serde_json::from_str(&text).unwrap());
            }
        }
    }
}

#[test]
fn splits_content_length_frames() {
    let mut splitter = ContentLengthSplitter::new();
    assert!(splitter.push(b"Content-Length: 2\r\n").is_empty());
    assert!(splitter.push(b"\r\n{").is_empty());
    assert_eq!(splitter.push(b"}Content-Length: 4\r\n\r\n[1]\n"), vec!["{}", "[1]\n"]);
    // Header names are case-insensitive and other headers are ignored.
    assert_eq!(
        splitter.push(b"content-type: application/json\r\nCONTENT-LENGTH:  2 \r\n\r\n{}"),
        vec!["{}"]
    );
    // A frame without a valid length is skipped up to its blank line.
    assert_eq!(
        splitter.push(b"X: 1\r\n\r\nContent-Length: x\r\n\r\nContent-Length: 2\r\n\r\n{}"),
        vec!["{}"]
    );
    // A length counts bytes, not characters; a split character survives.
    let body = "\"é\"".as_bytes();
    let frame = [format!("Content-Length: {}\r\n\r\n", body.len()).as_bytes(), body].concat();
    let (head, tail) = frame.split_at(frame.len() - 2);
    assert!(splitter.push(head).is_empty());
    assert_eq!(splitter.push(tail), vec!["\"é\""]);
    // An empty body is dropped.
    assert!(splitter.push(b"Content-Length: 0\r\n\r\n").is_empty());
}

#[test]
fn frames_outbound_messages_with_their_byte_length() {
    assert_eq!(
        Framing::ContentLength.frame("{\"a\":\"é\"}\n".into()),
        b"Content-Length: 10\r\n\r\n{\"a\":\"\xc3\xa9\"}".to_vec()
    );
    assert_eq!(Framing::Readline.frame("{}\n".into()), b"{}\n".to_vec());
}

#[test]
fn connects_and_round_trips_requests() {
    let Some(cli) = Cli::start() else { return };
    let connect = cli.call("connect", Some("{}")).unwrap();
    assert_eq!(connect, json!({ "protocolVersion": 3, "argv": HEADLESS_ARGS }));
    let params = r#"{"z":1,"a":[1.50,"ünï"]}"#;
    let id = cli.connection.request("echo", Some(params)).unwrap();
    // The CLI's own text reaches the caller, key order kept.
    match cli.next() {
        Event::Response { id: got, outcome: Ok(text) } => {
            assert_eq!(got, id);
            assert_eq!(
                serde_json::from_str::<Value>(&text).unwrap(),
                json!({"z":1,"a":[1.5,"ünï"]})
            );
            assert!(text.find("\"z\"").unwrap() < text.find("\"a\"").unwrap());
        }
        other => panic!("unexpected {other:?}"),
    }
    assert_eq!(cli.call("split", None).unwrap(), json!({ "text": "ünïcode" }));
}

#[test]
fn reports_errors_like_the_sdk() {
    let Some(cli) = Cli::start() else { return };
    let error = cli.call("fail", None).unwrap_err();
    assert_eq!((error.code, error.message.as_str()), (-32001.0, "nope"));
    assert_eq!(error.data.as_deref(), Some(r#"{"why":1}"#));
    let bare = cli.call("fail_bare", None).unwrap_err();
    assert_eq!((bare.code, bare.message.as_str()), (-32603.0, "Unknown Copilot CLI error"));
    let unknown = cli.call("nope", None).unwrap_err();
    assert_eq!(unknown.message, "Unhandled method nope");
    assert_eq!(
        cli.connection.request("echo", Some("{bad")).unwrap_err(),
        CopilotCallError::InvalidJson("key must be a string at line 1 column 2".into())
    );
}

#[test]
fn delivers_notifications_and_cli_requests() {
    let Some(cli) = Cli::start() else { return };
    let id = cli.connection.request("notify_twice", None).unwrap();
    let mut seen = Vec::new();
    loop {
        match cli.next() {
            Event::Notification { method, params } => seen.push((method, params)),
            Event::Response { id: got, .. } if got == id => break,
            other => panic!("unexpected {other:?}"),
        }
    }
    assert_eq!(seen.len(), 2);
    assert_eq!(seen[0].0, "session.event");
    assert!(seen[1].1.contains("héllo"));

    let ask = cli.connection.request("ask", None).unwrap();
    let Event::Request { id, method, params } = cli.next() else {
        panic!("expected a CLI request")
    };
    assert_eq!(
        (id.as_str(), method.as_str(), params.as_str()),
        ("\"srv-1\"", "userInput.request", r#"{"question":"ok?"}"#)
    );
    cli.connection.respond(&id, r#"{"answer":"yes"}"#).unwrap();
    match cli.next() {
        Event::Response { id: got, outcome: Ok(text) } => {
            assert_eq!(got, ask);
            assert_eq!(text, r#"{"answer":"yes"}"#);
        }
        other => panic!("unexpected {other:?}"),
    }
    // An error answer reaches the CLI too.
    let ask = cli.connection.request("ask", None).unwrap();
    let Event::Request { id, .. } = cli.next() else { panic!("expected a CLI request") };
    cli.connection.respond_error(&id, -32000.0, "no handler");
    match cli.next() {
        Event::Response { id: got, outcome: Ok(text) } => {
            assert_eq!(got, ask);
            assert_eq!(text, r#"{"error":{"code":-32000,"message":"no handler"}}"#);
        }
        other => panic!("unexpected {other:?}"),
    }
}

#[test]
fn closes_with_the_exit_code_and_stderr() {
    let Some(cli) = Cli::start() else { return };
    // A pending request fails through the one `Closed` event.
    cli.connection.request("exit", None).unwrap();
    match cli.next() {
        Event::Closed { reason } => {
            assert_eq!(reason, "CLI server exited with code 3\nstderr: bye")
        }
        other => panic!("unexpected {other:?}"),
    }
    assert_eq!(
        cli.connection.request("echo", None).unwrap_err(),
        CopilotCallError::Closed("CLI server exited with code 3\nstderr: bye".into())
    );
}

#[test]
fn ending_input_lets_the_cli_exit_on_its_own() {
    let Some(cli) = Cli::start() else { return };
    cli.call("connect", Some("{}")).unwrap();
    cli.connection.end_input();
    loop {
        if let Event::Closed { reason } = cli.next() {
            assert_eq!(reason, "CLI server exited with code 0");
            break;
        }
    }
}

#[test]
fn reports_a_missing_program_like_the_sdk() {
    let options =
        CopilotSpawnOptions { command: "coc-no-such-copilot".into(), ..Default::default() };
    let error = CopilotConnection::spawn(&options, |_| {}).err().unwrap();
    assert_eq!(error, "Failed to start CLI server: spawn coc-no-such-copilot ENOENT");
}
