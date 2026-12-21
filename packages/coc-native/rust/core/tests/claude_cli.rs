//! The Claude Code CLI connection: newline-delimited stream-json both ways,
//! against a scripted CLI (`fixtures/claude/fake-cli.cjs`) shaped like
//! Claude Code's control protocol. Without `node` on `PATH` the process
//! tests are skipped.

use std::path::{Path, PathBuf};
use std::sync::mpsc::{self, Receiver};
use std::time::Duration;

use coc_native_core::claude::{
    ClaudeCallError, ClaudeConnection, ClaudeEvent, ClaudeSpawnOptions, STREAM_JSON_ARGS,
};
use coc_native_core::jsonrpc_stdio::Event;
use serde_json::{json, Value};

fn node_available() -> bool {
    std::process::Command::new("node").arg("--version").output().is_ok_and(|o| o.status.success())
}

fn fake_cli() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/claude/fake-cli.cjs")
}

struct Cli {
    connection: ClaudeConnection,
    events: Receiver<ClaudeEvent>,
}

impl Cli {
    fn start() -> Option<Self> {
        if !node_available() {
            eprintln!("node not on PATH; skipping");
            return None;
        }
        let (sender, events) = mpsc::channel();
        let mut args = vec![fake_cli().to_string_lossy().into_owned()];
        args.extend(STREAM_JSON_ARGS.iter().map(|a| a.to_string()));
        let options = ClaudeSpawnOptions { command: "node".into(), args, ..Default::default() };
        let connection = ClaudeConnection::spawn(&options, move |batch| {
            for event in batch {
                let _ = sender.send(event);
            }
        })
        .unwrap();
        Some(Self { connection, events })
    }

    fn next(&self) -> ClaudeEvent {
        self.events.recv_timeout(Duration::from_secs(10)).expect("an event from the CLI")
    }

    /// Send a control request and wait for its answer, skipping other events.
    fn call(&self, subtype: &str, params: Option<&str>) -> Result<Value, String> {
        let id = self.connection.request(subtype, params).unwrap();
        loop {
            if let Event::Response { id: got, outcome } = self.next() {
                assert_eq!(got, id);
                return outcome.map(|text| serde_json::from_str(&text).unwrap());
            }
        }
    }
}

#[test]
fn initializes_and_round_trips_control_requests() {
    let Some(cli) = Cli::start() else { return };
    // Junk lines before the answer are skipped; a line split byte by byte
    // still arrives whole.
    let init = cli.call("initialize", Some(r#"{"hooks":{"PostToolUse":[]}}"#)).unwrap();
    assert_eq!(init, json!({ "argv": STREAM_JSON_ARGS, "hooks": { "PostToolUse": [] } }));
    let id = cli.connection.request("echo", Some(r#"{"z":1,"a":[1.50,"ünï"]}"#)).unwrap();
    match cli.next() {
        Event::Response { id: got, outcome: Ok(text) } => {
            assert_eq!(got, id);
            assert_eq!(
                serde_json::from_str::<Value>(&text).unwrap(),
                json!({"z":1,"a":[1.5,"ünï"]})
            );
        }
        other => panic!("unexpected {other:?}"),
    }
    assert_eq!(cli.call("echo", None).unwrap(), json!({}));
    assert_eq!(cli.call("legacy", None).unwrap(), json!({ "old": true }));
}

#[test]
fn reports_errors_like_the_sdk() {
    let Some(cli) = Cli::start() else { return };
    assert_eq!(cli.call("fail", None).unwrap_err(), "nope");
    assert_eq!(cli.call("fail_bare", None).unwrap_err(), "Unknown Claude Code error");
    assert_eq!(cli.call("nope", None).unwrap_err(), "Unsupported control request subtype: nope");
    assert_eq!(
        cli.connection.request("echo", Some("{bad")).unwrap_err(),
        ClaudeCallError::InvalidJson("key must be a string at line 1 column 2".into())
    );
}

#[test]
fn sends_messages_and_delivers_what_the_cli_says() {
    let Some(cli) = Cli::start() else { return };
    cli.connection
        .notify("", Some(r#"{"type":"user","message":{"role":"user","content":"hi"},"parent_tool_use_id":null,"session_id":""}"#))
        .unwrap();
    let Event::Notification { method, params } = cli.next() else { panic!("expected a message") };
    assert_eq!(method, "assistant");
    assert!(params.contains("echo: hi"));
    let Event::Notification { method, params } = cli.next() else { panic!("expected a message") };
    assert_eq!(method, "result");
    assert_eq!(serde_json::from_str::<Value>(&params).unwrap()["result"], "héllo");
}

#[test]
fn answers_cli_control_requests() {
    let Some(cli) = Cli::start() else { return };
    let ask = cli.connection.request("ask", None).unwrap();
    let Event::Request { id, method, params } = cli.next() else {
        panic!("expected a CLI request")
    };
    assert_eq!(
        (id.as_str(), method.as_str(), params.as_str()),
        (
            "\"cli-1\"",
            "can_use_tool",
            r#"{"subtype":"can_use_tool","tool_name":"Bash","input":{"command":"ls"}}"#
        )
    );
    cli.connection.respond(&id, r#"{"behavior":"allow"}"#).unwrap();
    match cli.next() {
        Event::Response { id: got, outcome: Ok(text) } => {
            assert_eq!(got, ask);
            assert_eq!(text, r#"{"behavior":"allow"}"#);
        }
        other => panic!("unexpected {other:?}"),
    }
    let ask = cli.connection.request("ask", None).unwrap();
    let Event::Request { id, .. } = cli.next() else { panic!("expected a CLI request") };
    cli.connection.respond_error(&id, 0.0, "denied \"here\"");
    match cli.next() {
        Event::Response { id: got, outcome: Ok(text) } => {
            assert_eq!(got, ask);
            assert_eq!(text, r#"{"error":"denied \"here\""}"#);
        }
        other => panic!("unexpected {other:?}"),
    }
}

#[test]
fn closes_with_the_exit_code_and_stderr() {
    let Some(cli) = Cli::start() else { return };
    cli.connection.request("exit", None).unwrap();
    let expected = "Claude Code process exited with code 3\nstderr: bye";
    match cli.next() {
        Event::Closed { reason } => assert_eq!(reason, expected),
        other => panic!("unexpected {other:?}"),
    }
    assert_eq!(
        cli.connection.request("echo", None).unwrap_err(),
        ClaudeCallError::Closed(expected.into())
    );
}

#[test]
fn ending_input_lets_the_cli_exit_on_its_own() {
    let Some(cli) = Cli::start() else { return };
    cli.call("echo", None).unwrap();
    cli.connection.end_input();
    loop {
        if let Event::Closed { reason } = cli.next() {
            assert_eq!(reason, "Claude Code process exited with code 0");
            break;
        }
    }
}

#[test]
fn reports_a_missing_program_like_the_sdk() {
    let options = ClaudeSpawnOptions { command: "coc-no-such-claude".into(), ..Default::default() };
    let error = ClaudeConnection::spawn(&options, |_| {}).err().unwrap();
    assert_eq!(error, "Failed to spawn Claude Code process: spawn coc-no-such-claude ENOENT");
}
