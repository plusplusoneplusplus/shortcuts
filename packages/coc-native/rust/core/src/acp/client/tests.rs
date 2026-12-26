//! [`AcpTurn`] and [`probe`] against the mock agent in
//! `tests/fixtures/acp_turn/mock-agent.mjs` (run with `node`; the tests skip
//! when `node` is missing). coc's agent `acp-sdk-service.test.ts` runs
//! the same agent through the TypeScript service.

use std::cell::Cell;
use std::path::PathBuf;
use std::process::Command;
use std::sync::mpsc::{self, Receiver};
use std::time::Duration;

use super::*;
use crate::acp::turn::TurnEvent;

const WAIT: Duration = Duration::from_secs(20);
/// The wait for a turn's first output, which comes once `node` has started the
/// mock agent and it answered the handshake. On a fresh Windows runner the
/// first `node` processes took 6-21 s to start (Dec 26: the four ACP tests that
/// ran first timed out at 20 s on their first output, the four after them took
/// 4 s, later ones under 0.2 s). Every later output keeps [`WAIT`].
const START_WAIT: Duration = Duration::from_secs(60);

fn node() -> Option<String> {
    let node = std::env::var("NODE").unwrap_or_else(|_| "node".into());
    Command::new(&node).arg("--version").output().ok().filter(|o| o.status.success()).map(|_| node)
}

fn spawn(env: &[(&str, &str)]) -> Option<AcpSpawnOptions> {
    let node = node()?;
    let script =
        PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/acp_turn/mock-agent.mjs");
    let mut vars: Vec<(String, String)> = std::env::vars().collect();
    vars.extend(env.iter().map(|(k, v)| ((*k).to_owned(), (*v).to_owned())));
    Some(AcpSpawnOptions {
        command: node,
        args: vec![script.to_string_lossy().into_owned()],
        cwd: None,
        env: Some(vars),
    })
}

macro_rules! agent {
    ($($env:expr),*) => {
        match spawn(&[$($env),*]) {
            Some(spawn) => spawn,
            None => {
                eprintln!("skipped: node not found");
                return;
            }
        }
    };
}

struct Run {
    turn: AcpTurn,
    rx: Receiver<TurnOutput>,
    /// Whether the turn has said anything yet (see [`START_WAIT`]).
    started: Cell<bool>,
}

impl Run {
    fn start(spec: TurnSpec) -> Self {
        let (tx, rx) = mpsc::channel();
        let turn = AcpTurn::start(
            spec,
            Box::new(move |batch| {
                for output in batch {
                    let _ = tx.send(output);
                }
            }),
        );
        Self { turn, rx, started: Cell::new(false) }
    }

    fn next(&self) -> TurnOutput {
        let (wait, what) = if self.started.get() {
            (WAIT, "the next turn output")
        } else {
            (START_WAIT, "the first turn output (the agent never answered its start)")
        };
        let output = self
            .rx
            .recv_timeout(wait)
            .unwrap_or_else(|error| panic!("no {what} within {wait:?}: {error:?}"));
        self.started.set(true);
        output
    }

    /// Outputs up to and including the first that `stop` matches.
    fn until(&self, stop: impl Fn(&TurnOutput) -> bool) -> Vec<TurnOutput> {
        let mut seen = Vec::new();
        loop {
            let output = self.next();
            let last = stop(&output);
            seen.push(output);
            if last {
                return seen;
            }
        }
    }

    fn opened(&self) -> String {
        match self.until(|o| matches!(o, TurnOutput::Opened { .. } | TurnOutput::Error(_))).pop() {
            Some(TurnOutput::Opened { session_id }) => session_id,
            other => panic!("not opened: {other:?}"),
        }
    }

    fn end(&self) -> Vec<TurnOutput> {
        self.until(|o| matches!(o, TurnOutput::Ended { .. } | TurnOutput::Error(_)))
    }

    fn reply(&self) -> (String, TurnOutput) {
        let outputs = self.end();
        let text = outputs
            .iter()
            .filter_map(|o| match o {
                TurnOutput::Event(TurnEvent::Text { text, .. }) => Some(text.as_str()),
                _ => None,
            })
            .collect();
        (text, outputs.last().cloned().unwrap())
    }
}

fn spec(spawn: AcpSpawnOptions) -> TurnSpec {
    TurnSpec {
        spawn,
        cwd: std::env::temp_dir().to_string_lossy().into_owned(),
        ..TurnSpec::default()
    }
}

fn ended(reason: &str) -> TurnOutput {
    TurnOutput::Ended { stop_reason: Some(reason.into()) }
}

fn ask_info(run: &Run, prompt: &str) -> Json {
    run.turn.prompt(prompt.into(), Vec::new());
    let (text, end) = run.reply();
    assert_eq!(end, ended("end_turn"));
    Json::parse(&text).expect("INFO reply")
}

#[test]
fn a_turn_opens_a_session_and_streams_the_reply() {
    let run = Run::start(spec(agent!()));
    let session_id = run.opened();
    assert!(session_id.starts_with("mock-"));
    run.turn.prompt("hi".into(), Vec::new());
    let outputs = run.end();
    let texts: Vec<&TurnOutput> =
        outputs.iter().filter(|o| matches!(o, TurnOutput::Event(_))).collect();
    assert_eq!(
        texts,
        vec![
            &TurnOutput::Event(TurnEvent::Text { text: "Echo: ".into(), new_block: false }),
            &TurnOutput::Event(TurnEvent::Text { text: "hi".into(), new_block: false }),
        ]
    );
    // The thought chunk is activity without an event.
    assert_eq!(outputs.iter().filter(|o| **o == TurnOutput::Activity).count(), 3);
    assert_eq!(outputs.last(), Some(&ended("end_turn")));
}

#[test]
fn a_loaded_session_hides_its_replayed_history() {
    let run = Run::start(TurnSpec { session_id: Some("mock-earlier".into()), ..spec(agent!()) });
    assert_eq!(run.opened(), "mock-earlier");
    let info = ask_info(&run, "INFO");
    assert_eq!(info.get("turns"), Some(&Json::Num(2.0)));
    assert_eq!(info.get("sessionId").and_then(Json::as_str), Some("mock-earlier"));
}

#[test]
fn a_failed_load_starts_a_new_session_unless_strict() {
    let run = Run::start(TurnSpec { session_id: Some("other".into()), ..spec(agent!()) });
    let outputs = run.until(|o| matches!(o, TurnOutput::Opened { .. }));
    assert_eq!(outputs[0], TurnOutput::LoadFailed("Session not found.".into()));
    assert!(
        matches!(&outputs[1], TurnOutput::Opened { session_id } if session_id.starts_with("mock-"))
    );

    let run = Run::start(TurnSpec {
        session_id: Some("other".into()),
        strict_resume: true,
        ..spec(agent!())
    });
    assert_eq!(run.next(), TurnOutput::Error(TurnError::Failed("Session not found.".into())));
}

#[test]
fn a_strict_resume_needs_load_session() {
    let run = Run::start(TurnSpec {
        session_id: Some("mock-1".into()),
        strict_resume: true,
        ..spec(agent!(("MOCK_ACP_NO_LOAD", "1")))
    });
    assert_eq!(run.next(), TurnOutput::Error(TurnError::NoLoadSession));
    // Without strict, a session the agent can't load is a new one.
    let run = Run::start(TurnSpec {
        session_id: Some("mock-1".into()),
        ..spec(agent!(("MOCK_ACP_NO_LOAD", "1")))
    });
    assert_ne!(run.opened(), "mock-1");
}

#[test]
fn the_system_text_goes_where_the_agent_takes_it() {
    let run = Run::start(TurnSpec {
        system_text: "be brief".into(),
        ..spec(agent!(("MOCK_ACP_SYSTEM_PROMPT", "1")))
    });
    run.opened();
    let info = ask_info(&run, "INFO");
    assert_eq!(info.get("systemPrompt").and_then(Json::as_str), Some("be brief"));
    assert_eq!(info.get("prompt").and_then(Json::as_str), Some("INFO"));

    let run = Run::start(TurnSpec { system_text: "be brief".into(), ..spec(agent!()) });
    run.opened();
    let info = ask_info(&run, "INFO");
    assert_eq!(info.get("systemPrompt"), Some(&Json::Null));
    assert_eq!(
        info.get("prompt").and_then(Json::as_str),
        Some("<system>\nbe brief\n</system>\n\nINFO")
    );

    // A continued session never gets it again.
    let run = Run::start(TurnSpec {
        system_text: "be brief".into(),
        session_id: Some("mock-x".into()),
        ..spec(agent!())
    });
    run.opened();
    assert_eq!(ask_info(&run, "INFO").get("prompt").and_then(Json::as_str), Some("INFO"));
}

#[test]
fn mcp_servers_and_the_tool_bridge_reach_the_agent() {
    let bridge = ToolBridge {
        http_url: "http://127.0.0.1:1/mcp".into(),
        command: "node".into(),
        ..ToolBridge::default()
    };
    let configs = vec![
        ("files".to_owned(), r#"{"command":"npx"}"#.to_owned()),
        ("events".to_owned(), r#"{"type":"sse","url":"https://h"}"#.to_owned()),
    ];
    let run = Run::start(TurnSpec {
        mcp_servers: configs.clone(),
        bridge: Some(bridge.clone()),
        ..spec(agent!())
    });
    let outputs = run.until(|o| matches!(o, TurnOutput::Opened { .. }));
    assert_eq!(
        outputs[0],
        TurnOutput::SkippedServer(SkippedServer { name: "events".into(), transport: "sse".into() })
    );
    let info = ask_info(&run, "INFO");
    assert_eq!(info.get("mcpServers").unwrap().stringify(), r#"["files","coc_llm_tools"]"#);
    assert_eq!(info.get("mcpServerTypes").unwrap().stringify(), r#"["stdio","http"]"#);

    let run = Run::start(TurnSpec {
        mcp_servers: configs,
        bridge: Some(bridge),
        ..spec(agent!(("MOCK_ACP_NO_HTTP", "1")))
    });
    run.opened();
    assert_eq!(
        ask_info(&run, "INFO").get("mcpServerTypes").unwrap().stringify(),
        r#"["stdio","stdio"]"#
    );
}

#[test]
fn image_attachments_go_inline() {
    let dir = tempfile::tempdir().unwrap();
    let png = dir.path().join("a.png");
    std::fs::write(&png, [0u8; 4]).unwrap();
    let run = Run::start(spec(agent!()));
    run.opened();
    run.turn.prompt(
        "INFO".into(),
        vec![
            Attachment { path: png.to_string_lossy().into_owned(), kind: "file".into() },
            Attachment { path: "b.txt".into(), kind: "file".into() },
        ],
    );
    let (text, _) = run.reply();
    let info = Json::parse(&text).unwrap();
    assert_eq!(info.get("images"), Some(&Json::Num(1.0)));
    assert!(info
        .get("prompt")
        .and_then(Json::as_str)
        .unwrap()
        .ends_with("Attached files/directories:\n- b.txt"));
}

#[test]
fn tool_calls_become_events() {
    let run = Run::start(spec(agent!()));
    run.opened();
    run.turn.prompt("TOOLFAIL".into(), Vec::new());
    let events: Vec<TurnEvent> = run
        .end()
        .into_iter()
        .filter_map(|o| match o {
            TurnOutput::Event(e) => Some(e),
            _ => None,
        })
        .collect();
    assert_eq!(
        events[..3],
        [
            TurnEvent::ToolStart {
                id: "t1".into(),
                name: "bash".into(),
                parameters: Some(r#"{"command":"ls"}"#.into())
            },
            TurnEvent::ToolProgress {
                id: "t1".into(),
                name: "bash".into(),
                message: "line2".into()
            },
            TurnEvent::ToolFailed { id: "t1".into(), name: "bash".into(), error: "boom".into() },
        ]
    );
}

fn permission(run: &Run) -> (u64, Option<String>, String) {
    match run.until(|o| matches!(o, TurnOutput::Permission { .. })).pop() {
        Some(TurnOutput::Permission { ask, tool_call_id, request }) => (ask, tool_call_id, request),
        other => panic!("{other:?}"),
    }
}

#[test]
fn permission_requests_are_answered_by_the_caller() {
    for (verdict, chosen) in [
        (Some(PermissionVerdict { approved: true, lasting: false }), "yes"),
        (Some(PermissionVerdict { approved: true, lasting: true }), "always"),
        (Some(PermissionVerdict { approved: false, lasting: false }), "no"),
        (None, "cancelled"),
    ] {
        let run = Run::start(spec(agent!()));
        run.opened();
        run.turn.prompt("PERMISSION".into(), Vec::new());
        let (ask, tool_call_id, request) = permission(&run);
        assert_eq!(tool_call_id.as_deref(), Some("p1"));
        assert!(
            request.starts_with(r#"{"kind":"shell","fullCommandText":"rm -rf build""#),
            "{request}"
        );
        run.turn.answer(ask, verdict);
        let (text, end) = run.reply();
        assert!(text.ends_with(&format!("permission:{chosen}")), "{text}");
        assert_eq!(end, ended("end_turn"));
    }
}

#[test]
fn a_permission_answered_after_cancel_is_cancelled() {
    let run = Run::start(spec(agent!()));
    run.opened();
    run.turn.prompt("PERMISSION".into(), Vec::new());
    let (ask, _, _) = permission(&run);
    run.turn.cancel();
    run.turn.answer(ask, Some(PermissionVerdict { approved: true, lasting: true }));
    let (text, _) = run.reply();
    assert!(text.ends_with("permission:cancelled"), "{text}");
}

#[test]
fn cancel_asks_the_agent_to_stop() {
    let run = Run::start(spec(agent!()));
    run.opened();
    run.turn.prompt("HANG".into(), Vec::new());
    run.until(|o| matches!(o, TurnOutput::Event(TurnEvent::Text { .. })));
    run.turn.cancel();
    assert_eq!(run.end().pop(), Some(ended("cancelled")));
}

#[test]
fn dispose_ends_the_turn_at_once() {
    let run = Run::start(spec(agent!()));
    run.opened();
    run.turn.prompt("HANG".into(), Vec::new());
    run.until(|o| matches!(o, TurnOutput::Event(TurnEvent::Text { .. })));
    run.turn.dispose();
    assert_eq!(run.end().pop(), Some(TurnOutput::Error(TurnError::Failed(DISPOSED.into()))));
}

#[test]
fn prompt_errors_and_crashes_fail_the_turn() {
    let run = Run::start(spec(agent!()));
    run.opened();
    run.turn.prompt("ERROR".into(), Vec::new());
    assert_eq!(run.end().pop(), Some(TurnOutput::Error(TurnError::Failed("mock failure".into()))));

    let run = Run::start(spec(agent!()));
    run.opened();
    run.turn.prompt("CRASH".into(), Vec::new());
    match run.end().pop() {
        Some(TurnOutput::Error(TurnError::Failed(reason))) => {
            assert!(reason.starts_with("agent process exited (code 3)"), "{reason}")
        }
        other => panic!("{other:?}"),
    }
}

#[test]
fn startup_failures_fail_the_turn() {
    let run = Run::start(spec(AcpSpawnOptions {
        command: "definitely-not-an-acp-agent".into(),
        ..AcpSpawnOptions::default()
    }));
    match run.next() {
        TurnOutput::Error(TurnError::Failed(reason)) => {
            assert!(reason.starts_with("failed to start 'definitely-not-an-acp-agent'"), "{reason}")
        }
        other => panic!("{other:?}"),
    }
    let run = Run::start(spec(agent!(("MOCK_ACP_PROTOCOL", "2"))));
    assert_eq!(
        run.next(),
        TurnOutput::Error(TurnError::Failed("unsupported ACP protocol version 2".into()))
    );
}

#[test]
fn the_probe_checks_the_handshake() {
    let ok = agent!();
    assert_eq!(probe(&ok, START_WAIT), Ok(()));
    assert_eq!(
        probe(&agent!(("MOCK_ACP_PROTOCOL", "3")), START_WAIT),
        Err("unsupported ACP protocol version 3".into())
    );
    let missing = AcpSpawnOptions {
        command: "definitely-not-an-acp-agent".into(),
        ..AcpSpawnOptions::default()
    };
    assert!(probe(&missing, WAIT).unwrap_err().starts_with("failed to start"));
    let silent =
        AcpSpawnOptions { args: vec!["-e".into(), "setInterval(() => {}, 1000)".into()], ..ok };
    assert_eq!(
        probe(&silent, Duration::from_millis(300)),
        Err("no ACP handshake within 300ms".into())
    );
}
