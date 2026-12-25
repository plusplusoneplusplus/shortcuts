//! [`CodexClient`] against the fake app-server in
//! `tests/fixtures/codex_client/fake-app-server.mjs` (run with `node`; the
//! tests skip when `node` is missing). Same cases as the TypeScript client's
//! tests, plus the error paths.

use std::cell::RefCell;
use std::collections::VecDeque;
use std::path::PathBuf;
use std::process::Command;
use std::sync::mpsc;
use std::time::Duration;

use super::*;

const WAIT: Duration = Duration::from_secs(20);

fn node() -> Option<String> {
    let node = std::env::var("NODE").unwrap_or_else(|_| "node".into());
    Command::new(&node).arg("--version").output().ok().filter(|o| o.status.success()).map(|_| node)
}

struct Fake {
    spawn: CodexAppServerSpawnOptions,
    log: PathBuf,
    _dir: tempfile::TempDir,
}

impl Fake {
    fn new() -> Option<Self> {
        let node = node()?;
        let dir = tempfile::tempdir().expect("tempdir");
        let log = dir.path().join("log.txt");
        let script = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("tests/fixtures/codex_client/fake-app-server.mjs");
        let mut env: Vec<(String, String)> = std::env::vars().collect();
        env.push(("FAKE_CODEX_LOG".into(), log.to_string_lossy().into_owned()));
        let spawn = CodexAppServerSpawnOptions {
            command: node,
            prefix_args: vec![script.to_string_lossy().into_owned()],
            env: Some(env),
        };
        Some(Self { spawn, log, _dir: dir })
    }

    fn lines(&self) -> Vec<String> {
        std::fs::read_to_string(&self.log)
            .map(|text| text.lines().map(str::to_owned).collect())
            .unwrap_or_default()
    }

    fn count(&self, line: &str) -> usize {
        self.lines().iter().filter(|l| *l == line).count()
    }
}

macro_rules! fake {
    () => {
        match Fake::new() {
            Some(fake) => fake,
            None => {
                eprintln!("skipped: node not found");
                return;
            }
        }
    };
}

/// A running turn's output, read in order.
struct Run {
    id: TurnId,
    rx: mpsc::Receiver<TurnOutput>,
    /// Events read while waiting for an approval.
    held: RefCell<VecDeque<Json>>,
    /// Approvals the turn asked, not yet taken by [`Run::approval`].
    asked: RefCell<VecDeque<Json>>,
}

impl Run {
    fn new(id: TurnId, rx: mpsc::Receiver<TurnOutput>) -> Self {
        Self { id, rx, held: RefCell::default(), asked: RefCell::default() }
    }

    /// The next event, or the turn's end as `Err`. Approvals are set aside.
    fn next(&self) -> Result<Json, Result<(), String>> {
        loop {
            if let Some(event) = self.held.borrow_mut().pop_front() {
                return Ok(event);
            }
            match self.rx.recv_timeout(WAIT).expect("turn output") {
                TurnOutput::Event(text) => return Ok(Json::parse(&text).expect("event json")),
                TurnOutput::Approval(text) => {
                    self.asked.borrow_mut().push_back(Json::parse(&text).expect("approval json"))
                }
                TurnOutput::Done => return Err(Ok(())),
                TurnOutput::Error(message) => return Err(Err(message)),
            }
        }
    }

    /// Wait for the turn to ask for an approval; the events before it stay
    /// for [`Run::next`].
    fn approval(&self) -> Json {
        loop {
            if let Some(asked) = self.asked.borrow_mut().pop_front() {
                return asked;
            }
            match self.rx.recv_timeout(WAIT).expect("turn output") {
                TurnOutput::Event(text) => {
                    self.held.borrow_mut().push_back(Json::parse(&text).expect("event json"))
                }
                TurnOutput::Approval(text) => return Json::parse(&text).expect("approval json"),
                end => panic!("the turn ended without asking: {end:?}"),
            }
        }
    }

    /// Every event up to the end, and how the turn ended.
    fn finish(self) -> (Vec<Json>, Result<(), String>) {
        let mut events = Vec::new();
        loop {
            match self.next() {
                Ok(event) => events.push(event),
                Err(end) => {
                    assert!(
                        self.rx.recv_timeout(Duration::from_millis(100)).is_err(),
                        "output after the turn's end"
                    );
                    return (events, end);
                }
            }
        }
    }
}

fn start(client: &CodexClient, fake: &Fake, thread: Option<&str>, prompt: &str) -> Run {
    start_with(client, &fake.spawn, thread, prompt)
}

fn start_with(
    client: &CodexClient,
    spawn: &CodexAppServerSpawnOptions,
    thread: Option<&str>,
    prompt: &str,
) -> Run {
    start_under(client, spawn, thread, prompt, None)
}

fn start_under(
    client: &CodexClient,
    spawn: &CodexAppServerSpawnOptions,
    thread: Option<&str>,
    prompt: &str,
    approval_policy: Option<&str>,
) -> Run {
    let (tx, rx) = mpsc::channel();
    let options = ThreadOptions {
        working_directory: Some(std::env::temp_dir().to_string_lossy().into_owned()),
        approval_policy: approval_policy.map(str::to_owned),
        ..Default::default()
    };
    let input = Json::Str(prompt.into()).stringify();
    let id = client.run_turn(
        spawn.clone(),
        thread.map(str::to_owned),
        options,
        input,
        Box::new(move |batch| {
            for output in batch {
                let _ = tx.send(output);
            }
        }),
    );
    Run::new(id, rx)
}

fn run(client: &CodexClient, fake: &Fake, thread: Option<&str>, prompt: &str) -> Vec<Json> {
    let (events, end) = start(client, fake, thread, prompt).finish();
    assert_eq!(end, Ok(()), "{prompt}");
    events
}

fn kind(event: &Json) -> &str {
    event.get("type").and_then(Json::as_str).unwrap_or("")
}

fn item_type(event: &Json) -> &str {
    event.get("item").and_then(|item| item.get("type")).and_then(Json::as_str).unwrap_or("")
}

fn block<T: Send + 'static>(rx: oneshot::Receiver<T>) -> T {
    let (tx, out) = mpsc::channel();
    thread::spawn(move || {
        let _ = tx.send(rx.blocking_recv());
    });
    out.recv_timeout(WAIT).expect("reply in time").expect("reply sent")
}

fn json(text: &str) -> Json {
    Json::parse(text).expect("json")
}

#[test]
fn starts_a_thread_and_translates_a_turn() {
    let fake = fake!();
    let client = CodexClient::new(false);
    let events = run(&client, &fake, None, "hello files");
    assert_eq!(events[0], json(r#"{"type":"thread.started","thread_id":"thread-1"}"#));
    let file_change = events
        .iter()
        .find(|e| kind(e) == "item.completed" && item_type(e) == "fileChange")
        .expect("fileChange");
    assert_eq!(
        file_change.get("item").and_then(|i| i.get("changes")),
        Some(&json(r#"[{"path":"a.txt","kind":"add","diff":"+a"}]"#))
    );
    let plan = events.iter().find(|e| kind(e) == "item.updated").expect("todo list");
    let items = plan.get("item").and_then(|i| i.get("items"));
    assert_eq!(
        items,
        Some(&json(
            r#"[{"text":"write a.txt","completed":true},{"text":"test","completed":false}]"#
        ))
    );
    let message = events
        .iter()
        .find(|e| kind(e) == "item.completed" && item_type(e) == "agentMessage")
        .expect("message");
    assert_eq!(
        message.get("item").and_then(|i| i.get("text")).and_then(Json::as_str),
        Some("echo: hello files")
    );
    assert_eq!(
        events.last(),
        Some(&json(
            r#"{"type":"turn.completed","usage":{"input_tokens":10,"cached_input_tokens":2,"output_tokens":5,"reasoning_output_tokens":1}}"#
        ))
    );
    assert!(!client.has_active_turn("thread-1"));
}

#[test]
fn reuses_one_process_and_resumes_an_unknown_thread_once() {
    let fake = fake!();
    let client = CodexClient::new(false);
    run(&client, &fake, None, "one");
    run(&client, &fake, Some("thread-1"), "two");
    run(&client, &fake, Some("thread-9"), "three");
    run(&client, &fake, Some("thread-9"), "four");
    assert_eq!(fake.count("spawn"), 1);
    assert_eq!(fake.lines().iter().filter(|l| l.starts_with("thread/resume")).count(), 1);
}

#[test]
fn connect_starts_the_process() {
    let fake = fake!();
    let client = CodexClient::new(false);
    assert_eq!(block(client.connect(fake.spawn.clone())), Ok(()));
    assert_eq!(block(client.connect(fake.spawn.clone())), Ok(()));
    run(&client, &fake, None, "one");
    assert_eq!(fake.count("spawn"), 1);
    assert_eq!(fake.count("initialize"), 1);
}

#[test]
fn steers_the_running_turn_and_refuses_otherwise() {
    let fake = fake!();
    let client = CodexClient::new(false);
    assert!(!block(client.steer("thread-1".into(), json(r#""early""#).stringify())));
    let turn = start(&client, &fake, None, "please wait");
    loop {
        let event = turn.next().expect("event before the end");
        if kind(&event) == "item.completed" && item_type(&event) == "userMessage" {
            break;
        }
    }
    assert!(client.has_active_turn("thread-1"));
    assert!(block(client.steer("thread-1".into(), json(r#""also do X""#).stringify())));
    let (events, end) = turn.finish();
    assert_eq!(end, Ok(()));
    let texts: Vec<_> = events
        .iter()
        .filter(|e| kind(e) == "item.completed" && item_type(e) == "agentMessage")
        .filter_map(|e| e.get("item").and_then(|i| i.get("text")).and_then(Json::as_str))
        .collect();
    assert_eq!(texts, ["steered: also do X"]);
    assert!(!client.has_active_turn("thread-1"));
    assert!(!block(client.steer("thread-1".into(), json(r#""late""#).stringify())));
}

#[test]
fn a_turn_that_is_starting_takes_a_steer_once_it_runs() {
    for cancelled in [false, true] {
        let mut fake = fake!();
        let env = fake.spawn.env.as_mut().expect("env");
        env.push(("FAKE_TURN_START_MS".into(), "500".into()));
        let client = CodexClient::new(false);
        let turn = start(&client, &fake, None, "please wait");
        while fake.count("turn/start") == 0 {
            std::thread::sleep(Duration::from_millis(5));
        }
        assert!(!client.has_active_turn("thread-1"));
        let steer = client.steer("thread-1".into(), json(r#""also do X""#).stringify());
        if cancelled {
            client.cancel(turn.id);
        }
        assert_eq!(block(steer), !cancelled);
        let (_, end) = turn.finish();
        assert_eq!(end, if cancelled { Err(ABORTED.into()) } else { Ok(()) });
        assert_eq!(fake.count("turn/steer"), usize::from(!cancelled));
    }
}

#[test]
fn cancel_interrupts_and_ends_request_aborted() {
    let fake = fake!();
    let client = CodexClient::new(false);
    let turn = start(&client, &fake, None, "please wait");
    loop {
        let event = turn.next().expect("event before the end");
        if kind(&event) == "item.completed" {
            break;
        }
    }
    client.cancel(turn.id);
    client.cancel(turn.id);
    let (_, end) = turn.finish();
    assert_eq!(end, Err(ABORTED.into()));
    assert_eq!(fake.count("turn/interrupt"), 1);
    // The process survives and runs the next turn on the same thread.
    let events = run(&client, &fake, Some("thread-1"), "next");
    assert_eq!(kind(events.last().expect("event")), "turn.completed");
    assert_eq!(fake.count("spawn"), 1);
}

#[test]
fn cancel_before_the_turn_starts_ends_it_without_starting() {
    let fake = fake!();
    let client = CodexClient::new(false);
    let turn = start(&client, &fake, None, "please wait");
    let id = turn.id;
    client.cancel(id);
    let (_, end) = turn.finish();
    assert_eq!(end, Err(ABORTED.into()));
    assert!(!client.has_active_turn("thread-1"));
    // Cancelling an unknown or finished turn does nothing.
    client.cancel(id);
    client.cancel(999);
    run(&client, &fake, None, "after");
}

#[test]
fn forwards_message_deltas() {
    let fake = fake!();
    let client = CodexClient::new(false);
    let deltas: Vec<_> = run(&client, &fake, None, "stream")
        .into_iter()
        .filter(|e| kind(e) == "agent_message.delta")
        .filter_map(|e| e.get("delta").and_then(Json::as_str).map(str::to_owned))
        .collect();
    assert_eq!(deltas, ["Hel", "lo", "World"]);
}

#[test]
fn reports_a_failed_turn_as_turn_failed() {
    let fake = fake!();
    let client = CodexClient::new(false);
    let events = run(&client, &fake, None, "fail please");
    assert_eq!(
        events.last(),
        Some(&json(r#"{"type":"turn.failed","error":{"message":"model refused"}}"#))
    );
}

#[test]
fn passes_thread_config_and_restarts_when_it_changes() {
    let fake = fake!();
    let client = CodexClient::new(false);
    let config = |port: u16| {
        Some(format!(r#"{{"mcp_servers":{{"coc":{{"url":"http://127.0.0.1:{port}/mcp"}}}}}}"#))
    };
    client.set_thread_config(config(1));
    run(&client, &fake, None, "one");
    client.set_thread_config(config(1));
    run(&client, &fake, Some("thread-1"), "two");
    assert_eq!(fake.count("spawn"), 1);
    client.set_thread_config(config(2));
    run(&client, &fake, Some("thread-1"), "three");
    assert_eq!(fake.count("spawn"), 2);
    assert_eq!(fake.count("thread/start config"), 1);
    assert_eq!(fake.count("thread/resume config"), 1);
}

#[test]
fn a_new_thread_takes_its_instructions_and_ephemeral_flag() {
    let mut fake = fake!();
    if let Some(env) = fake.spawn.env.as_mut() {
        env.push(("FAKE_LOG_PARAMS".into(), "1".into()));
    }
    let client = CodexClient::new(false);
    let (tx, rx) = mpsc::channel();
    let options = ThreadOptions {
        base_instructions: Some("Only text".into()),
        ephemeral: true,
        ..Default::default()
    };
    let sink = Box::new(move |batch: Vec<TurnOutput>| {
        for output in batch {
            let _ = tx.send(output);
        }
    });
    let id = client.run_turn(fake.spawn.clone(), None, options, r#""one""#.into(), sink);
    assert_eq!(Run::new(id, rx).finish().1, Ok(()));
    let lines = fake.lines();
    let start = lines.iter().find(|l| l.starts_with("thread/start")).expect("thread/start");
    assert!(start.contains(r#""baseInstructions":"Only text""#), "{start}");
    assert!(start.contains(r#""ephemeral":true"#), "{start}");
}

#[test]
fn idle_close_stops_the_process_after_each_turn() {
    let fake = fake!();
    let client = CodexClient::new(true);
    run(&client, &fake, None, "one");
    run(&client, &fake, Some("thread-1"), "two");
    assert_eq!(fake.count("spawn"), 2);
    assert_eq!(fake.lines().iter().filter(|l| l.starts_with("thread/resume")).count(), 1);
}

#[test]
fn two_threads_run_turns_at_once() {
    let fake = fake!();
    let client = CodexClient::new(false);
    run(&client, &fake, None, "one");
    run(&client, &fake, None, "two");
    let first = start(&client, &fake, Some("thread-1"), "please wait");
    let second = start(&client, &fake, Some("thread-2"), "hello");
    let (_, end) = second.finish();
    assert_eq!(end, Ok(()));
    assert!(client.has_active_turn("thread-1"));
    client.cancel(first.id);
    assert_eq!(first.finish().1, Err(ABORTED.into()));
}

#[test]
fn fails_the_turn_when_the_process_exits() {
    let Some(node) = node() else { return };
    let client = CodexClient::new(false);
    let spawn = CodexAppServerSpawnOptions {
        command: node,
        prefix_args: vec!["-e".into(), "process.exit(3)".into()],
        env: None,
    };
    let (_, end) = start_with(&client, &spawn, None, "hi").finish();
    let message = end.expect_err("turn fails");
    assert!(message.contains("exited"), "{message}");
    // A later turn tries a fresh process again.
    let (_, end) = start_with(&client, &spawn, None, "again").finish();
    assert!(end.expect_err("turn fails").contains("exited"));
}

#[test]
fn fails_the_turn_when_codex_cannot_start() {
    let client = CodexClient::new(false);
    let spawn = CodexAppServerSpawnOptions {
        command: "coc-no-such-codex-binary".into(),
        prefix_args: Vec::new(),
        env: None,
    };
    let (events, end) = start_with(&client, &spawn, None, "hi").finish();
    assert!(events.is_empty());
    assert!(end.is_err());
    assert!(block(client.connect(spawn)).is_err());
}

#[test]
fn a_process_dying_mid_turn_fails_it_and_the_next_turn_respawns() {
    let fake = fake!();
    let client = CodexClient::new(false);
    let turn = start(&client, &fake, None, "please wait");
    loop {
        if kind(&turn.next().expect("event")) == "item.completed" {
            break;
        }
    }
    // A config change restarts the process under the running turn.
    client.set_thread_config(Some(r#"{"x":1}"#.into()));
    run(&client, &fake, Some("thread-7"), "other");
    let (_, end) = turn.finish();
    assert_eq!(end, Err(CLOSED.into()));
    // The dropped turn's thread is resumed on the new process.
    run(&client, &fake, Some("thread-1"), "again");
    assert_eq!(fake.count("spawn"), 2);
    assert_eq!(fake.count("thread/resume config"), 2);
}

#[test]
fn close_fails_running_turns_and_refuses_later_work() {
    let fake = fake!();
    let client = CodexClient::new(false);
    let turn = start(&client, &fake, None, "please wait");
    loop {
        if kind(&turn.next().expect("event")) == "item.completed" {
            break;
        }
    }
    client.close();
    assert_eq!(turn.finish().1, Err(CLOSED.into()));
    let (_, end) = start(&client, &fake, None, "late").finish();
    assert_eq!(end, Err(CLIENT_CLOSED.into()));
    assert_eq!(block(client.connect(fake.spawn.clone())), Err(CLIENT_CLOSED.into()));
    assert!(!block(client.steer("thread-1".into(), json(r#""x""#).stringify())));
    drop(client);
}

#[test]
fn bad_input_fails_the_turn() {
    let fake = fake!();
    let client = CodexClient::new(false);
    let (tx, rx) = mpsc::channel();
    client.run_turn(
        fake.spawn.clone(),
        None,
        ThreadOptions::default(),
        "not json".into(),
        Box::new(move |b| {
            for o in b {
                let _ = tx.send(o);
            }
        }),
    );
    let end = Run::new(0, rx).finish().1;
    assert!(end.is_err());
}

fn approval_id(asked: &Json) -> u64 {
    match asked.get("approvalId") {
        Some(Json::Num(id)) => *id as u64,
        other => panic!("no approval id: {other:?}"),
    }
}

/// The text of the turn's last reply.
fn reply_text(events: &[Json]) -> String {
    events
        .iter()
        .rev()
        .find(|e| kind(e) == "item.completed" && item_type(e) == "agentMessage")
        .and_then(|e| e.get("item").and_then(|i| i.get("text")).and_then(Json::as_str))
        .expect("reply")
        .to_owned()
}

#[test]
fn a_command_waits_for_the_answer_before_it_runs() {
    let fake = fake!();
    let client = CodexClient::new(false);
    let turn = start_under(&client, &fake.spawn, None, "approve it", Some(ASKING_POLICY));
    let asked = turn.approval();
    assert_eq!(
        asked.get("command").and_then(Json::as_str),
        Some("/bin/bash -lc 'dd if=/dev/zero of=/dev/null count=1'")
    );
    let approval = approval_id(&asked);
    // Nothing runs, and nothing is answered, until the caller decides.
    thread::sleep(Duration::from_millis(300));
    assert!(fake.lines().iter().all(|l| !l.starts_with("answer")), "{:?}", fake.lines());
    client.answer_approval(turn.id, approval, true);
    let (events, end) = turn.finish();
    assert_eq!(end, Ok(()));
    assert_eq!(reply_text(&events), "decision:accept");
}

#[test]
fn a_denied_command_is_declined() {
    let fake = fake!();
    let client = CodexClient::new(false);
    let turn = start_under(&client, &fake.spawn, None, "approve it", Some(ASKING_POLICY));
    let approval = approval_id(&turn.approval());
    client.answer_approval(turn.id, approval, false);
    let (events, end) = turn.finish();
    assert_eq!(end, Ok(()));
    assert_eq!(reply_text(&events), "decision:decline");
}

#[test]
fn file_changes_and_mcp_tool_calls_run_without_a_question() {
    let fake = fake!();
    let client = CodexClient::new(false);
    for (prompt, answer) in [("approve patch", "decision:accept"), ("approve mcp", "action:accept")]
    {
        let turn = start_under(&client, &fake.spawn, None, prompt, Some(ASKING_POLICY));
        let (events, end) = turn.finish();
        assert_eq!(end, Ok(()), "{prompt}");
        assert_eq!(reply_text(&events), answer, "{prompt}");
    }
}

#[test]
fn a_command_ask_that_cannot_be_screened_is_declined() {
    let fake = fake!();
    let client = CodexClient::new(false);
    for prompt in ["approve stdin", "approve nocmd"] {
        let turn = start_under(&client, &fake.spawn, None, prompt, Some(ASKING_POLICY));
        let (events, end) = turn.finish();
        assert_eq!(end, Ok(()));
        assert_eq!(reply_text(&events), "decision:decline", "{prompt}");
    }
}

#[test]
fn every_turn_states_its_approval_policy_to_a_loaded_thread() {
    let mut fake = fake!();
    if let Some(env) = fake.spawn.env.as_mut() {
        env.push(("FAKE_LOG_PARAMS".into(), "1".into()));
    }
    let client = CodexClient::new(false);
    let first = start_under(&client, &fake.spawn, None, "one", Some(ASKING_POLICY));
    assert_eq!(first.finish().1, Ok(()));
    let second = start_under(&client, &fake.spawn, Some("thread-1"), "two", None);
    assert_eq!(second.finish().1, Ok(()));
    let third = start_under(&client, &fake.spawn, Some("thread-1"), "three", Some(ASKING_POLICY));
    assert_eq!(third.finish().1, Ok(()));
    assert_eq!(fake.count("thread/resume"), 0);
    let lines = fake.lines();
    let turns: Vec<_> = lines.iter().filter(|l| l.starts_with("turn/start")).collect();
    assert_eq!(turns.len(), 3);
    assert!(turns[0].contains(r#""approvalPolicy":"untrusted""#), "{}", turns[0]);
    assert!(turns[1].contains(r#""approvalPolicy":"never""#), "{}", turns[1]);
    assert!(turns[2].contains(r#""approvalPolicy":"untrusted""#), "{}", turns[2]);
}

#[test]
fn approval_requests_of_a_thread_that_does_not_ask_are_refused() {
    let fake = fake!();
    let client = CodexClient::new(false);
    for policy in [None, Some("never")] {
        let turn = start_under(&client, &fake.spawn, None, "approve it", policy);
        let (events, end) = turn.finish();
        assert_eq!(end, Ok(()));
        assert_eq!(reply_text(&events), "decision:CoC does not handle this request");
    }
}
