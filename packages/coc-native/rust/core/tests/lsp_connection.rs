//! The language-server connection: LSP framing and classification sans IO,
//! and the client against the scripted server the TypeScript boundary test
//! also drives (`packages/coc-native/test/fixtures/lsp/scripted-server.cjs`).
//! Without `node` on `PATH` the process tests are skipped.

use std::path::{Path, PathBuf};
use std::sync::mpsc::{self, Receiver};
use std::time::Duration;

use coc_native_core::jsonrpc_stdio::wire::{LspSplitter, LSP_REPORT};
use coc_native_core::jsonrpc_stdio::{Classified, Protocol};
use coc_native_core::language_servers::connection::{
    Lsp, LspClient, LspEvent, LspPayload, LspRpcError, LspSpawnOptions,
};

fn frame(body: &str) -> String {
    format!("Content-Length: {}\r\n\r\n{body}", body.len())
}

#[test]
fn splitter_reads_split_frames_and_reports_unusable_headers() {
    let mut splitter = LspSplitter::new();
    let body = "{\"text\":\"😀\"}";
    let bytes = frame(body).into_bytes();
    let split = bytes.len() - 4;
    assert!(splitter.push(&bytes[..split]).is_empty());
    assert_eq!(splitter.push(&bytes[split..]), vec![body.to_owned()]);

    let other =
        format!("X-Other: 1\r\ncontent-length : {}\r\nContent-Length: 1\r\n\r\n{body}", body.len());
    assert_eq!(splitter.push(other.as_bytes()), vec![body.to_owned()]);

    let lines =
        splitter.push(b"X-Other: 1\r\n\r\nContent-Length: +3\r\n\r\nContent-Length: 0\r\n\r\n");
    assert_eq!(
        lines,
        vec![
            format!("{LSP_REPORT}Unusable message header: \"X-Other: 1\""),
            format!("{LSP_REPORT}Unusable message header: \"Content-Length: +3\""),
            String::new(),
        ]
    );
    let lines = splitter.push(b"Content-Length: 99999999999\r\n\r\n{}");
    assert_eq!(
        lines,
        vec![format!("{LSP_REPORT}Message of 99999999999 bytes exceeds the 33554432 byte limit")]
    );
    assert_eq!(splitter.push(frame("{}").as_bytes()), vec!["{}".to_owned()]);
}

fn report(message: &str) -> Option<Classified<LspPayload, Result<Option<String>, LspRpcError>>> {
    Some(Classified::Notification {
        method: String::new(),
        params: LspPayload::Report(message.into()),
    })
}

#[test]
fn classifies_messages_like_the_typescript_property_checks() {
    assert_eq!(
        Lsp::classify(r#"{"jsonrpc":"2.0","method":"n","params":{"a":1}}"#),
        Some(Classified::Notification {
            method: "n".into(),
            params: LspPayload::Params(Some(r#"{"a":1}"#.into()))
        })
    );
    assert_eq!(Lsp::classify(r#"{"method":5}"#), None);
    assert_eq!(
        Lsp::classify(r#"{"id":1.0,"method":"m"}"#),
        Some(Classified::Request {
            id: "1".into(),
            method: "m".into(),
            params: LspPayload::Params(None),
            refusal: None
        })
    );
    assert_eq!(
        Lsp::classify(r#"{"id":"x","method":{"a":1}}"#),
        Some(Classified::Request {
            id: "\"x\"".into(),
            method: String::new(),
            params: LspPayload::Refused,
            refusal: Some((-32601.0, "Unhandled request: [object Object]".into())),
        })
    );
    assert_eq!(
        Lsp::classify(r#"{"id":2,"result":null}"#),
        Some(Classified::Response { id: 2.0, outcome: Ok(Some("null".into())) })
    );
    assert_eq!(
        Lsp::classify(r#"{"id":2}"#),
        Some(Classified::Response { id: 2.0, outcome: Ok(None) })
    );
    assert_eq!(
        Lsp::classify(r#"{"id":3,"error":{"code":-1,"message":7,"data":[1]}}"#),
        Some(Classified::Response {
            id: 3.0,
            outcome: Err(LspRpcError {
                message: "7".into(),
                code: Some("-1".into()),
                data: Some("[1]".into())
            }),
        })
    );
    assert_eq!(
        Lsp::classify(r#"{"id":3,"error":"text"}"#),
        Some(Classified::Response {
            id: 3.0,
            outcome: Err(LspRpcError {
                message: "Language server error".into(),
                code: None,
                data: None
            }),
        })
    );
    assert_eq!(
        Lsp::classify(r#"{"id":3,"error":0,"result":1}"#),
        Some(Classified::Response { id: 3.0, outcome: Ok(Some("1".into())) })
    );
    assert_eq!(Lsp::classify(r#"{"id":"late","result":1}"#), None);
    assert_eq!(Lsp::classify(r#"{"id":null}"#), report("Response without an id: no error body"));
    assert_eq!(
        Lsp::classify(r#"{"jsonrpc":"2.0"}"#),
        report(r#"Unroutable message: {"jsonrpc":"2.0"}"#)
    );
    assert_eq!(Lsp::classify("null"), report("Unroutable message: null"));
    assert!(matches!(
        Lsp::classify(""),
        Some(Classified::Notification { params: LspPayload::Report(message), .. })
            if message.starts_with("Message body is not JSON: SyntaxError: ")
    ));
    assert_eq!(Lsp::classify(&format!("{LSP_REPORT}problem")), report("problem"));
}

fn node_available() -> bool {
    std::process::Command::new("node").arg("--version").output().is_ok_and(|o| o.status.success())
}

fn server() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("../../test/fixtures/lsp/scripted-server.cjs")
}

fn start(timeout_ms: f64) -> Option<(LspClient, Receiver<LspEvent>)> {
    if !node_available() {
        eprintln!("node not on PATH; skipping");
        return None;
    }
    let (sender, events) = mpsc::channel();
    let options = LspSpawnOptions {
        command: "node".into(),
        args: vec![server().to_string_lossy().into_owned()],
        ..Default::default()
    };
    let client = LspClient::spawn(&options, timeout_ms, move |batch| {
        for event in batch {
            let _ = sender.send(event);
        }
    })
    .unwrap();
    Some((client, events))
}

fn next(events: &Receiver<LspEvent>) -> LspEvent {
    events.recv_timeout(Duration::from_secs(10)).expect("an event from the server")
}

#[test]
fn requests_time_out_pause_while_suspended_and_cancel() {
    let Some((client, events)) = start(10_000.0) else { return };
    let id = client.request("echo", Some(r#"{"a":[1.5,"ü"]}"#), None, true).unwrap();
    assert_eq!(next(&events), LspEvent::Result { id, result: Some(r#"{"a":[1.5,"ü"]}"#.into()) });

    client.set_timeouts_suspended(true);
    let paused = client.request("slow", None, Some(60.0), true).unwrap();
    let bounded = client.request("slow", None, Some(40.0), false).unwrap();
    assert_eq!(
        next(&events),
        LspEvent::Failure {
            id: bounded,
            failure: "timeout",
            error: LspRpcError {
                message: "slow timed out after 40ms".into(),
                code: None,
                data: None
            },
        }
    );
    assert!(events.recv_timeout(Duration::from_millis(200)).is_err());
    client.set_timeouts_suspended(false);
    assert!(
        matches!(next(&events), LspEvent::Failure { id, failure: "timeout", .. } if id == paused)
    );

    let cancelled = client.request("slow", None, Some(0.0), true).unwrap();
    assert!(client.cancel(cancelled));
    assert!(!client.cancel(cancelled));
    let received = client.request("received", None, None, true).unwrap();
    let LspEvent::Result { id, result: Some(result) } = next(&events) else { panic!("no result") };
    assert_eq!(id, received);
    let cancels = result.matches(r#""method":"$/cancelRequest""#).count();
    assert_eq!(cancels, 3, "{result}");
    assert_eq!(client.pending_count(), 0);
}

#[test]
fn reports_the_exit_after_close_and_refuses_requests() {
    let Some((client, events)) = start(0.0) else { return };
    let id = client.request("stderr", Some(r#"{"text":"bye\n"}"#), None, true).unwrap();
    assert_eq!(next(&events), LspEvent::Result { id, result: Some("null".into()) });
    client.close();
    assert!(!client.notify("exit", Some(r#"{"code":4}"#)).unwrap());
    assert!(client.request("echo", None, None, true).is_err());
    client.kill(coc_native_core::child_process::SIGKILL);
    let exit = next(&events);
    assert!(
        matches!(&exit, LspEvent::Exit { how } if how.starts_with("signal ") || how.starts_with("exit code ")),
        "{exit:?}"
    );
    assert_eq!(client.stderr(), "bye\n");
}

#[test]
fn spawn_failure_carries_the_node_error_code() {
    let options =
        LspSpawnOptions { command: "coc-lsp-missing-binary".into(), ..Default::default() };
    let Err(failure) = LspClient::spawn(&options, 0.0, |_| {}) else { panic!("spawned") };
    assert_eq!(failure.code.as_deref(), Some("ENOENT"));
    assert_eq!(failure.message, "spawn coc-lsp-missing-binary ENOENT");
}

#[test]
fn a_server_that_never_publishes_is_asked_for_diagnostics() {
    if !node_available() {
        return;
    }
    let script = Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../../test/fixtures/lsp/pull-diagnostics-server.cjs");
    let (tx, rx) = mpsc::channel();
    let options = LspSpawnOptions {
        command: "node".into(),
        args: vec![script.to_string_lossy().into_owned()],
        cwd: None,
        env: None,
    };
    let client = LspClient::spawn(&options, 10_000.0, move |events| {
        for event in events {
            let _ = tx.send(event);
        }
    })
    .unwrap();
    client.enable_pull_diagnostics();
    let next = || rx.recv_timeout(Duration::from_secs(20)).expect("an event");
    let published = |version: u32, text: &str| LspEvent::Notification {
        method: "textDocument/publishDiagnostics".into(),
        params: Some(format!(
            r#"{{"uri":"file:///a.cs","version":{version},"diagnostics":[{{"message":"{text}"}}]}}"#
        )),
    };

    let id = client.request("initialize", Some(r#"{"capabilities":{}}"#), None, true).unwrap();
    let LspEvent::Result { id: answered, result: Some(result) } = next() else {
        panic!("initialize was not answered");
    };
    assert_eq!(answered, id);
    assert!(result.contains(r#""diagnostic":{"dynamicRegistration":true}"#), "{result}");

    let open = r#"{"textDocument":{"uri":"file:///a.cs","version":1,"text":"first"}}"#;
    client.notify("textDocument/didOpen", Some(open)).unwrap();
    assert_eq!(next(), published(1, "first"));

    // Two quick edits are asked about once, and a refused request is retried.
    for (version, text) in [(2, "skipped"), (3, "busy")] {
        let edit = format!(
            r#"{{"textDocument":{{"uri":"file:///a.cs","version":{version}}},"contentChanges":[{{"text":"{text}"}}]}}"#
        );
        client.notify("textDocument/didChange", Some(&edit)).unwrap();
    }
    assert_eq!(next(), published(3, "busy"));

    client.notify("test/refresh", None).unwrap();
    let after = [next(), next()];
    assert!(after.contains(&published(3, "refreshed")), "{after:?}");
    assert!(
        after.contains(&LspEvent::Notification {
            method: "test/refreshAnswered".into(),
            params: Some(r#"{"result":null}"#.into()),
        }),
        "{after:?}"
    );
    assert_eq!(client.pending_count(), 0);
}
