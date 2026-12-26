//! `turn_end` against a real chat database: scripted providers write their
//! text and tools into the live turn and report events, and the stored turn,
//! the chat row, the performance row and the live events are what Node's
//! executors write for the same turn.

use std::sync::Mutex as StdMutex;

use tokio::sync::{mpsc, oneshot};

use async_trait::async_trait;
use coc_native_core::store::process_ops::{
    get_process_head_json, get_turns_json, insert_process_json,
};
use coc_native_core::store::turn_performance::{query_turns, TurnPerformanceFilter};
use serde_json::json;

use super::*;
use crate::chat_turns::{Links, McpTokens, Provider, Steer};
use crate::turn_guard::Approvals;
use crate::turn_guard::Guard;
use crate::turn_writes::Line;
use crate::turns::Turn;

/// What a scripted provider does, in order.
#[derive(Clone)]
enum Step {
    Text(&'static str),
    Tool(Value),
    Report(Event),
    /// Take (or refuse) the next steered message.
    Steer(bool),
    /// Wait until the turn is stopped.
    UntilStopped,
}

struct Scripted {
    chats: ChatDatabase,
    /// One script and reply per round.
    rounds: StdMutex<Vec<(Vec<Step>, Reply)>>,
    /// The prompt and session each round was given.
    seen: StdMutex<Vec<(String, Option<String>)>>,
}

#[async_trait]
impl Provider for Scripted {
    async fn run(&self, turn: &Prepared, mut links: Links) -> Reply {
        self.seen
            .lock()
            .unwrap()
            .push((turn.prompt.prompt.clone(), turn.settings.session_id.clone()));
        let (steps, reply) = self.rounds.lock().unwrap().remove(0);
        let live = self.chats.live_turns().get(&turn.ask.turn.process_id).expect("a live turn");
        for step in steps {
            match step {
                Step::Text(text) => {
                    live.chunk(text);
                }
                Step::Tool(event) => {
                    live.tool(&Js::from_value(&event));
                }
                Step::Report(event) => links.events.send(event).unwrap(),
                Step::Steer(take) => {
                    let steer = links.steers.recv().await.expect("a steered message");
                    steer.taken.send(take).unwrap();
                }
                Step::UntilStopped => links.cancel.cancelled().await,
            }
        }
        reply
    }
}

struct NoTokens;

#[async_trait]
impl McpTokens for NoTokens {
    async fn answer(&self, _request: &Value) -> Result<Value, String> {
        Err("none".into())
    }
}

struct Checker(StdMutex<Vec<Result<String, String>>>, StdMutex<Vec<String>>);

#[async_trait]
impl GoalChecker for Checker {
    async fn check(&self, prompt: &str) -> Result<String, String> {
        self.1.lock().unwrap().push(prompt.to_owned());
        self.0.lock().unwrap().remove(0)
    }
}

struct Setup {
    chats: ChatDatabase,
    _data: tempfile::TempDir,
}

fn setup(chat: Value, turns: Value) -> Setup {
    let data = tempfile::tempdir().unwrap();
    let chats = ChatDatabase::default();
    chats.open(data.path().to_str().unwrap()).unwrap();
    insert_process_json(&chats.get().unwrap(), &chat.to_string(), &turns.to_string()).unwrap();
    Setup { chats, _data: data }
}

/// A chat with one exchange behind it and the next message stored.
fn follow_up_chat() -> Setup {
    let chat = json!({
        "id": "c", "type": "chat", "promptPreview": "Hi", "fullPrompt": "Hi", "status": "queued",
        "startTime": "2026-01-01T00:00:00.000Z", "sdkSessionId": "s1",
        "activeProviderSession": { "provider": "copilot", "sessionId": "s1", "segmentId": "seg-a", "firstTurnIndex": 0, "boundAt": "2026-01-01T00:00:00.000Z" },
        "cumulativeTokenUsage": { "inputTokens": 10, "outputTokens": 5, "cacheReadTokens": 0, "cacheWriteTokens": 0, "totalTokens": 15, "turnCount": 1 },
        "metadata": { "type": "chat", "workspaceId": "w", "provider": "copilot", "model": "m1", "mode": "ask" },
    });
    let turns = json!([
        { "role": "user", "content": "Hi", "timestamp": "2026-01-01T00:00:01.000Z", "turnIndex": 0, "timeline": [] },
        { "role": "assistant", "content": "Hello", "timestamp": "2026-01-01T00:00:02.000Z", "turnIndex": 1, "timeline": [] },
        { "role": "user", "content": "More", "timestamp": "2026-01-01T00:00:03.000Z", "turnIndex": 2, "timeline": [] },
    ]);
    setup(chat, turns)
}

fn first_chat() -> Setup {
    let chat = json!({
        "id": "c", "type": "chat", "promptPreview": "Hi", "fullPrompt": "Hi", "status": "running",
        "startTime": "2026-01-01T00:00:00.000Z",
        "metadata": { "type": "chat", "workspaceId": "w", "provider": "copilot", "model": "m1", "mode": "ask" },
    });
    let turns = json!([{ "role": "user", "content": "Hi", "timestamp": "2026-01-01T00:00:01.000Z", "turnIndex": 0, "timeline": [] }]);
    setup(chat, turns)
}

fn ask(start: Start, prompt: &str) -> Ask {
    let mut payload = json!({ "kind": "chat", "prompt": prompt, "workspaceId": "w" });
    if start != Start::First {
        payload["processId"] = json!("c");
    }
    let turn = Turn {
        queue: 1,
        task_id: "t".into(),
        attempt: 1,
        process_id: "c".into(),
        repo_id: "w".into(),
        root_path: "/repo".into(),
        task_type: "chat".into(),
        kind: "chat".into(),
        provider: "copilot".into(),
        timeout_ms: None,
        payload: payload.to_string(),
        config: "{}".into(),
    };
    Ask::new(turn, json!({})).unwrap()
}

fn settings(resume: bool) -> Settings {
    Settings {
        provider: "copilot".into(),
        chat_mode: "ask".into(),
        mode: "interactive".into(),
        model: Some("m1".into()),
        reasoning_effort: Some("high".into()),
        session_id: resume.then(|| "s1".to_owned()),
        working_directory: "/repo".into(),
        ..Settings::default()
    }
}

/// A Node server that takes every event and keeps what it was told.
#[derive(Clone, Default)]
struct Node(Arc<StdMutex<Vec<(String, Value)>>>);

impl Node {
    async fn serve(&self) -> Upstream {
        use http_body_util::BodyExt;
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let told = Arc::clone(&self.0);
        tokio::spawn(async move {
            loop {
                let Ok((stream, _)) = listener.accept().await else { return };
                let told = Arc::clone(&told);
                let service = hyper::service::service_fn(
                    move |request: hyper::Request<hyper::body::Incoming>| {
                        let told = Arc::clone(&told);
                        async move {
                            let path = request.uri().path().to_owned();
                            let body = request.into_body().collect().await.unwrap().to_bytes();
                            let body: Value = serde_json::from_slice(&body).unwrap();
                            let name = path.rsplit('/').next().unwrap().to_owned();
                            told.lock().unwrap().push((name, body));
                            let answer = json!({ "result": null }).to_string();
                            let answer = http_body_util::Full::new(bytes::Bytes::from(answer));
                            hyper::Response::builder().status(200).body(answer)
                        }
                    },
                );
                let stream = hyper_util::rt::TokioIo::new(stream);
                tokio::spawn(
                    hyper::server::conn::http1::Builder::new().serve_connection(stream, service),
                );
            }
        });
        Upstream { addr, secret: hyper::header::HeaderValue::from_static("secret") }
    }

    fn told(&self) -> Vec<(String, Value)> {
        self.0.lock().unwrap().clone()
    }
}

/// A message the user steers in, and where its boundary goes.
struct SteerRequest {
    id: String,
    answer: oneshot::Sender<Option<Value>>,
}

type Steers = Arc<tokio::sync::Mutex<mpsc::UnboundedReceiver<SteerRequest>>>;

/// One run of the provider, as a runner does it: its events go to
/// [`TurnEnd::event`] in order, and steered messages take their place in the
/// reply before the provider is asked.
async fn round(
    end: &TurnEnd,
    provider: &dyn Provider,
    turn: Prepared,
    cancel: &CancellationToken,
    steers: Steers,
) -> Reply {
    let (events_tx, mut events) = mpsc::unbounded_channel();
    let (steer_tx, steer_rx) = mpsc::unbounded_channel();
    let guard = Guard {
        enabled: false,
        chat: "c".into(),
        approvals: Approvals::default(),
        approver: None,
        events: events_tx.clone(),
        stop: cancel.clone(),
    };
    let links = Links {
        events: events_tx,
        steers: steer_rx,
        cancel: cancel.clone(),
        guard,
        mcp_tokens: Arc::new(NoTokens),
    };
    let mut steers = steers.lock().await;
    let mut steering = Vec::new();
    let run = provider.run(&turn, links);
    tokio::pin!(run);
    let reply = loop {
        // The provider first: what it wrote before a steer came is before
        // the steer's marker.
        tokio::select! {
            biased;
            reply = &mut run => break reply,
            Some(event) = events.recv() => end.event(&turn, event).await,
            Some(request) = steers.recv() => {
                let Some(place) = end.live().steer(&request.id) else {
                    let _ = request.answer.send(None);
                    continue;
                };
                let (taken_tx, taken_rx) = oneshot::channel();
                let steer = Steer { text: "also this".into(), attachments: vec![], taken: taken_tx };
                let sent = steer_tx.send(steer).is_ok();
                steering.push(tokio::spawn(async move {
                    let taken = sent && taken_rx.await.unwrap_or(false);
                    let _ = request.answer.send(place.settle(taken));
                }));
            }
        }
    };
    while let Ok(event) = events.try_recv() {
        end.event(&turn, event).await;
    }
    drop(steer_tx);
    for task in steering {
        task.await.unwrap();
    }
    reply
}

struct Ran {
    outcome: Outcome,
    events: Vec<Value>,
    seen: Vec<(String, Option<String>)>,
    answers: Vec<Option<Value>>,
    told: Vec<(String, Value)>,
}

async fn run(
    setup: &Setup,
    start: Start,
    prompt: &str,
    rounds: Vec<(Vec<Step>, Reply)>,
    checker: Option<Arc<dyn GoalChecker>>,
    stop: bool,
    steers: Vec<&str>,
) -> Ran {
    let settings = settings(start != Start::First);
    let prompt = Prompt { prompt: prompt.to_owned(), ..Prompt::default() };
    run_with(setup, start, rounds, checker, stop, steers, settings, prompt).await
}

/// A turn as the runner drives it, from [`TurnEnd::begin`] to
/// [`TurnEnd::end`].
#[allow(clippy::too_many_arguments)]
async fn run_with(
    setup: &Setup,
    start: Start,
    rounds: Vec<(Vec<Step>, Reply)>,
    checker: Option<Arc<dyn GoalChecker>>,
    stop: bool,
    steers: Vec<&str>,
    settings: Settings,
    prompt: Prompt,
) -> Ran {
    let node = Node::default();
    let upstream = node.serve().await;
    let ask = ask(start, &prompt.prompt);
    let end = TurnEnd::begin(&setup.chats, &upstream, &ask, Some(1_000.0)).await;
    let (_, mut lines) = end.live().follow();
    let cancel = CancellationToken::new();
    let (steer_tx, steer_rx) = mpsc::unbounded_channel();
    let mut answers = Vec::new();
    for id in steers {
        let (answer, answered) = oneshot::channel();
        steer_tx.send(SteerRequest { id: id.into(), answer }).unwrap();
        answers.push(answered);
    }
    drop(steer_tx);
    let steers: Steers = Arc::new(tokio::sync::Mutex::new(steer_rx));
    if stop {
        let cancel = cancel.clone();
        tokio::spawn(async move {
            tokio::time::sleep(std::time::Duration::from_millis(30)).await;
            cancel.cancel();
        });
    }
    let provider = Scripted {
        chats: setup.chats.clone(),
        rounds: StdMutex::new(rounds),
        seen: StdMutex::default(),
    };
    let prepared = Prepared { ask: ask.clone(), settings, prompt, tools: None };
    let reply = match (turn_goal::parse_command(ask.text()), checker) {
        (None, _) => round(&end, &provider, prepared.clone(), &cancel, Arc::clone(&steers)).await,
        (Some(condition), Some(checker)) => {
            let (end, provider, cancel_ref) = (&end, &provider, &cancel);
            end.goal(&prepared, &condition, checker.as_ref(), &cancel, |next| {
                let steers = Arc::clone(&steers);
                async move { round(end, provider, next, cancel_ref, steers).await }
            })
            .await
        }
        (Some(_), None) => Reply {
            error: Some("A /goal message needs a goal checker.".into()),
            ..Reply::default()
        },
    };
    let outcome = end
        .end(Some(&prepared.settings), Some(&prepared.prompt), reply, cancel.is_cancelled())
        .await;
    let mut events = Vec::new();
    while let Ok(line) = lines.try_recv() {
        if let Line::Event { event, .. } = line {
            events.push(serde_json::from_str(&event.stringify().unwrap()).unwrap());
        }
    }
    let mut got = Vec::new();
    for answered in answers {
        got.push(answered.await.unwrap_or(None));
    }
    Ran {
        outcome,
        events,
        seen: provider.seen.into_inner().unwrap(),
        answers: got,
        told: node.told(),
    }
}

impl Setup {
    fn chat(&self) -> Value {
        let head = get_process_head_json(&self.chats.get().unwrap(), "c", false).unwrap().unwrap();
        serde_json::from_str(&head).unwrap()
    }

    fn turns(&self) -> Vec<Value> {
        serde_json::from_str(&get_turns_json(&self.chats.get().unwrap(), "c").unwrap()).unwrap()
    }

    fn last(&self) -> Value {
        self.turns().pop().unwrap()
    }

    fn performance(&self) -> Vec<TurnPerformanceRecord> {
        let database = self.chats.get().unwrap();
        turn_performance::ensure_turn_performance_table(&database).unwrap();
        let filter = TurnPerformanceFilter {
            process_id: Some("c".into()),
            ..TurnPerformanceFilter::default()
        };
        query_turns(&database, &filter).unwrap()
    }
}

fn usage() -> Value {
    json!({ "inputTokens": 100, "outputTokens": 20, "cacheReadTokens": 0, "cacheWriteTokens": 0, "totalTokens": 120, "turnCount": 1, "tokenLimit": 1000, "currentTokens": 300 })
}

fn answered(text: &str) -> Reply {
    Reply {
        text: text.into(),
        session_id: Some("s1".into()),
        model: Some("m2".into()),
        usage: Some(usage()),
        ..Reply::default()
    }
}

fn kinds(events: &[Value]) -> Vec<&str> {
    events.iter().map(|event| event["type"].as_str().unwrap_or_default()).collect()
}

#[tokio::test]
async fn a_follow_up_is_stored_with_the_chats_new_state() {
    let setup = follow_up_chat();
    let steps = vec![
        Step::Report(Event::Session("s1".into())),
        Step::Text("Hel"),
        Step::Text("lo again"),
        Step::Report(Event::Usage(json!({ "tokenLimit": 1000, "currentTokens": 250 }))),
    ];
    let ran = run(
        &setup,
        Start::FollowUp,
        "More",
        vec![(steps, answered("Hello again"))],
        None,
        false,
        vec![],
    )
    .await;
    assert_eq!(ran.outcome, Outcome::Done(None));
    let turn = setup.last();
    assert_eq!(turn["turnIndex"], 3);
    assert_eq!(turn["content"], "Hello again");
    assert_eq!(turn["model"], "m2");
    assert_eq!(turn["provider"], "copilot");
    assert_eq!(turn["segmentId"], "seg-a", "the resumed session keeps its segment");
    assert_eq!(turn["timeline"][0]["content"], "Hello again");
    assert_eq!(turn["tokenUsage"]["totalTokens"], 120);
    assert!(turn.get("streaming").is_none_or(|s| s == false));
    let chat = setup.chat();
    assert_eq!(chat["status"], "completed");
    assert_eq!(chat["result"], "Hello again");
    assert_eq!(chat["metadata"]["model"], "m2");
    assert_eq!(chat["metadata"]["workspaceId"], "w");
    assert_eq!(chat["tokenLimit"], 1000);
    assert_eq!(chat["currentTokens"], 300);
    assert_eq!(chat["cumulativeTokenUsage"]["totalTokens"], 135);
    assert_eq!(chat["cumulativeTokenUsage"]["turnCount"], 2);
    assert_eq!(chat["activeProviderSession"]["segmentId"], "seg-a");
    assert_eq!(chat["sdkSessionId"], "s1");
    let rows = setup.performance();
    assert_eq!(rows.len(), 1);
    let row = &rows[0];
    assert_eq!((row.turn_index, row.status.as_str()), (1.0, "completed"));
    assert_eq!(row.model.as_deref(), Some("m2"));
    assert_eq!(row.effort_tier.as_deref(), Some("high"));
    assert_eq!(row.mode.as_deref(), Some("ask"));
    assert_eq!(row.kind.as_deref(), Some("chat"));
    assert_eq!(row.output_tokens, Some(20.0));
    assert!(row.first_output_at.is_some() && row.ttft_ms.is_some());
    assert_eq!(row.enqueued_at, None, "a follow-up has no queue wait");
    // Text goes into the live turn at once; reports come over a channel.
    let mut seen = kinds(&ran.events);
    seen.sort_unstable();
    assert_eq!(
        seen,
        ["chunk", "chunk", "complete", "provider-session", "token-usage", "token-usage"]
    );
    let session = ran.events.iter().find(|e| e["type"] == "provider-session").unwrap();
    assert_eq!(session["turnIndex"], 3);
    let usage: Vec<&Value> = ran.events.iter().filter(|e| e["type"] == "token-usage").collect();
    assert_eq!(usage[0]["sessionCurrentTokens"], 250);
    let end = usage[1];
    assert_eq!(
        (end["turnIndex"].clone(), end["cumulativeTokenUsage"]["totalTokens"].clone()),
        (json!(3), json!(135))
    );
    assert!(end["conversationCostEstimate"].is_object());
    assert_eq!(ran.events.last().unwrap()["status"], "completed");
    assert!(setup.chats.live_turns().get("c").is_none(), "the live turn is over");
}

#[tokio::test]
async fn tools_and_suggestions_are_part_of_the_turn() {
    let setup = follow_up_chat();
    let steps = vec![
        Step::Tool(
            json!({ "type": "tool-start", "toolCallId": "t1", "toolName": "shell", "parameters": { "cmd": "ls" } }),
        ),
        Step::Tool(
            json!({ "type": "tool-complete", "toolCallId": "t1", "toolName": "shell", "result": "a.txt" }),
        ),
        Step::Tool(
            json!({ "type": "tool-complete", "toolCallId": "s", "toolName": "suggest_follow_ups", "result": "{\"suggestions\":[\"Next?\"]}" }),
        ),
        Step::Text("Done."),
    ];
    let reply = Reply { text: String::new(), ..answered("") };
    let ran = run(&setup, Start::FollowUp, "More", vec![(steps, reply)], None, false, vec![]).await;
    assert_eq!(ran.outcome, Outcome::Done(None));
    let turn = setup.last();
    assert_eq!(turn["content"], "(No text response)", "no reply text and no task_complete");
    assert_eq!(turn["toolCalls"][0]["id"], "t1");
    assert_eq!(turn["toolCalls"][0]["status"], "completed");
    assert_eq!(turn["toolCalls"][0]["args"], json!({ "cmd": "ls" }));
    assert_eq!(turn["suggestions"], json!(["Next?"]));
    assert_eq!(turn["timeline"].as_array().unwrap().len(), 3);
    assert!(
        setup.chat().get("result").is_none_or(Value::is_null),
        "an empty reply leaves no result"
    );
    let suggestions = ran.events.iter().find(|e| e["type"] == "suggestions").unwrap();
    assert_eq!(suggestions["turnIndex"], 3);
}

#[tokio::test]
async fn a_failed_follow_up_keeps_what_streamed() {
    let setup = follow_up_chat();
    let steps = vec![Step::Text("Part")];
    let reply =
        Reply { error: Some("model exploded".into()), text: "Part".into(), ..Reply::default() };
    let ran = run(&setup, Start::FollowUp, "More", vec![(steps, reply)], None, false, vec![]).await;
    assert_eq!(ran.outcome, Outcome::Failed("model exploded".into()));
    let turn = setup.last();
    assert_eq!(turn["content"], "Part");
    assert_eq!(turn["interrupted"], true);
    assert_eq!(turn["interruptionReason"], "model exploded");
    let chat = setup.chat();
    assert_eq!(
        (chat["status"].clone(), chat["error"].clone()),
        (json!("failed"), json!("model exploded"))
    );
    let row = &setup.performance()[0];
    assert_eq!(
        (row.status.as_str(), row.model.as_deref(), row.effort_tier.as_deref()),
        ("errored", Some("m1"), None)
    );
    assert_eq!(ran.events.last().unwrap()["status"], "failed");
}

#[tokio::test]
async fn a_failure_without_output_stores_the_error() {
    let setup = follow_up_chat();
    let reply = Reply { error: Some("no model".into()), ..Reply::default() };
    let ran =
        run(&setup, Start::FollowUp, "More", vec![(vec![], reply)], None, false, vec![]).await;
    assert_eq!(ran.outcome, Outcome::Failed("no model".into()));
    let turn = setup.last();
    assert_eq!(turn["content"], "Error: no model");
    assert!(turn.get("interrupted").is_none_or(|i| i == false));
}

#[tokio::test]
async fn a_stopped_turn_fails_its_open_tools() {
    let setup = follow_up_chat();
    let steps = vec![
        Step::Text("Working"),
        Step::Tool(
            json!({ "type": "tool-start", "toolCallId": "t1", "toolName": "shell", "parameters": {} }),
        ),
        Step::UntilStopped,
    ];
    let reply = Reply { error: Some("aborted".into()), text: "Working".into(), ..Reply::default() };
    let ran = run(&setup, Start::FollowUp, "More", vec![(steps, reply)], None, true, vec![]).await;
    assert_eq!(ran.outcome, Outcome::Cancelled);
    let turn = setup.last();
    assert_eq!(turn["interruptionReason"], "Stopped by user");
    let timeline = turn["timeline"].as_array().unwrap();
    let failed = timeline.last().unwrap();
    assert_eq!(
        (failed["type"].clone(), failed["toolCall"]["error"].clone()),
        (json!("tool-failed"), json!("Stopped by user"))
    );
    assert_eq!(setup.chat()["status"], "cancelled");
    assert_eq!(setup.performance()[0].status, "cancelled");
    assert_eq!(ran.events.last().unwrap()["status"], "cancelled");
}

#[tokio::test]
async fn a_reply_that_ends_after_a_stop_is_kept_as_stopped() {
    let setup = follow_up_chat();
    let steps = vec![Step::Text("Half"), Step::UntilStopped];
    let ran =
        run(&setup, Start::FollowUp, "More", vec![(steps, answered("Half"))], None, true, vec![])
            .await;
    assert_eq!(ran.outcome, Outcome::Cancelled);
    let turn = setup.last();
    assert_eq!(
        (turn["content"].clone(), turn["interrupted"].clone()),
        (json!("Half"), json!(true))
    );
    assert_eq!(setup.chat()["status"], "cancelled");
}

#[tokio::test]
async fn steered_messages_are_marked_where_they_came() {
    let setup = follow_up_chat();
    let steps = vec![Step::Text("Before "), Step::Steer(true), Step::Text("after")];
    let ran = run(
        &setup,
        Start::FollowUp,
        "More",
        vec![(steps, answered("Before after"))],
        None,
        false,
        vec!["st1"],
    )
    .await;
    assert_eq!(ran.outcome, Outcome::Done(None));
    let boundary = ran.answers[0].clone().expect("the first was taken");
    assert_eq!(boundary["steeringId"], "st1");
    assert_eq!(
        (
            boundary["contentOffset"].clone(),
            boundary["timelineIndex"].clone(),
            boundary["eventOffset"].clone()
        ),
        (json!(7), json!(1), json!(0))
    );
    let timeline = setup.last()["timeline"].as_array().unwrap().clone();
    let types: Vec<&str> = timeline.iter().map(|i| i["type"].as_str().unwrap()).collect();
    assert_eq!(types, ["content", "steering", "content"]);
    assert_eq!(timeline[1]["steeringId"], "st1");
    assert_eq!(timeline[1]["timelineIndex"], 1);
}

#[tokio::test]
async fn a_steer_the_provider_refuses_leaves_no_marker() {
    let setup = follow_up_chat();
    let steps = vec![Step::Text("Before "), Step::Steer(false), Step::Text("after")];
    let ran = run(
        &setup,
        Start::FollowUp,
        "More",
        vec![(steps, answered("Before after"))],
        None,
        false,
        vec!["st1"],
    )
    .await;
    assert_eq!(ran.answers, vec![None]);
    let timeline = setup.last()["timeline"].as_array().unwrap().clone();
    assert_eq!(timeline.len(), 1, "the two pieces merge again");
    assert_eq!(timeline[0]["content"], "Before after");
}

#[tokio::test]
async fn a_goal_runs_rounds_until_the_checker_says_met() {
    let setup = follow_up_chat();
    let rounds = vec![
        (
            vec![
                Step::Text("Tried."),
                Step::Tool(
                    json!({ "type": "tool-start", "toolCallId": "t1", "toolName": "shell", "parameters": { "cmd": "test" } }),
                ),
                Step::Tool(
                    json!({ "type": "tool-complete", "toolCallId": "t1", "toolName": "shell", "result": "1 failed" }),
                ),
            ],
            answered("Tried."),
        ),
        (vec![Step::Text("Fixed.")], Reply { session_id: Some("s1".into()), ..answered("Fixed.") }),
    ];
    let checker = Arc::new(Checker(
        StdMutex::new(vec![
            Ok(r#"{"verdict":"not_met","reason":"1 test fails"}"#.into()),
            Ok(r#"{"verdict":"met","reason":"all pass"}"#.into()),
        ]),
        StdMutex::default(),
    ));
    let ran = run(
        &setup,
        Start::FollowUp,
        "/goal tests pass",
        rounds,
        Some(checker.clone()),
        false,
        vec![],
    )
    .await;
    assert_eq!(ran.outcome, Outcome::Done(None));
    assert!(ran.seen[0].0.starts_with("Goal mode: keep working"));
    assert_eq!(
        ran.seen[1],
        (turn_goal::continuation("tests pass", "1 test fails"), Some("s1".into()))
    );
    let prompts = checker.1.lock().unwrap().clone();
    assert!(prompts[0].contains("- shell({\"cmd\":\"test\"}) → 1 failed"));
    assert!(prompts[1].contains("Your previous verdict was \"not met\" because:\n1 test fails"));
    let turn = setup.last();
    assert_eq!(turn["content"], "Tried.\n\nFixed.");
    assert_eq!(turn["tokenUsage"]["totalTokens"], 240, "both rounds' usage");
    let checks: Vec<&Value> =
        turn["timeline"].as_array().unwrap().iter().filter(|i| i["type"] == "goal-check").collect();
    assert_eq!(checks.len(), 2);
    assert_eq!(
        checks[0]["goalCheck"],
        json!({ "id": "goal-1", "round": 1, "phase": "not_met", "reason": "1 test fails" })
    );
    assert_eq!(checks[1]["goalCheck"]["phase"], "met");
    assert_eq!(setup.chat()["status"], "completed");
}

#[tokio::test]
async fn a_goal_ends_after_two_failed_checks() {
    let setup = follow_up_chat();
    let rounds = vec![(vec![], answered("a")), (vec![], answered("b"))];
    let checker = Arc::new(Checker(
        StdMutex::new(vec![Err("down".into()), Err("down".into())]),
        StdMutex::default(),
    ));
    let ran = run(&setup, Start::FollowUp, "/goal x", rounds, Some(checker), false, vec![]).await;
    assert_eq!(ran.outcome, Outcome::Done(None));
    let checks: Vec<Value> = setup.last()["timeline"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|i| i["type"] == "goal-check")
        .map(|i| i["goalCheck"].clone())
        .collect();
    assert_eq!(
        checks.last().unwrap(),
        &json!({ "id": "goal-2", "round": 2, "phase": "error", "reason": "The goal check failed: down" })
    );
    assert_eq!(
        checks[0]["reason"],
        "The check gave no verdict; keep working and show the evidence."
    );
}

#[tokio::test]
async fn a_goal_without_a_checker_fails_before_it_starts() {
    let setup = follow_up_chat();
    let ran = run(&setup, Start::FollowUp, "/goal x", vec![], None, false, vec![]).await;
    let Outcome::Failed(message) = ran.outcome else { panic!("failed") };
    assert!(message.contains("goal checker"));
    assert_eq!(setup.last()["content"], format!("Error: {message}"));
}

#[tokio::test]
async fn a_first_turn_answers_the_queue_with_its_result() {
    let setup = first_chat();
    let steps = vec![Step::Report(Event::Session("s9".into())), Step::Text("Hi there")];
    let reply = Reply { session_id: Some("s9".into()), ..answered("Hi there") };
    let ran = run(&setup, Start::First, "Hi", vec![(steps, reply)], None, false, vec![]).await;
    let Outcome::Done(Some(result)) = ran.outcome else { panic!("done with a result") };
    let result: Value = serde_json::from_str(&result).unwrap();
    assert_eq!(result["response"], "Hi there");
    assert_eq!(result["sessionId"], "s9");
    assert_eq!(result["effectiveModel"], "m2");
    assert_eq!(result["provider"], "copilot");
    assert!(result["segmentId"].as_str().unwrap().starts_with("seg-"));
    let chat = setup.chat();
    assert_eq!(chat["status"], "completed");
    assert_eq!(chat["sdkSessionId"], "s9");
    assert_eq!(chat["activeProviderSession"]["firstTurnIndex"], 0);
    let stored: Value = serde_json::from_str(chat["result"].as_str().unwrap()).unwrap();
    assert!(stored.get("timeline").is_none() && stored["response"] == "Hi there");
    assert_eq!(chat["cumulativeTokenUsage"]["totalTokens"], 120);
    let turn = setup.last();
    assert_eq!(
        (turn["turnIndex"].clone(), turn["segmentId"].clone()),
        (json!(1), result["segmentId"].clone())
    );
    let row = &setup.performance()[0];
    assert_eq!(
        (row.turn_index, row.enqueued_at.is_some(), row.status.as_str()),
        (0.0, true, "completed")
    );
    let session = ran.events.iter().find(|e| e["type"] == "provider-session").unwrap();
    assert_eq!(session["turnIndex"], 1);
}

#[tokio::test]
async fn a_first_turn_that_fails_settles_the_chat() {
    let setup = first_chat();
    let reply = Reply { error: Some("boom".into()), ..Reply::default() };
    let ran = run(&setup, Start::First, "Hi", vec![(vec![], reply)], None, false, vec![]).await;
    assert_eq!(ran.outcome, Outcome::Failed("boom".into()));
    assert_eq!(setup.turns().len(), 1, "no output, no turn");
    let chat = setup.chat();
    assert_eq!((chat["status"].clone(), chat["error"].clone()), (json!("failed"), json!("boom")));
    assert_eq!(setup.performance()[0].status, "errored");
    assert_eq!(kinds(&ran.events), ["complete"]);
}

#[tokio::test]
async fn capture_failure_does_not_undo_a_first_turns_reply_or_failed_status() {
    let setup = first_chat();
    let database = setup.chats.get().unwrap();
    let mut metadata = setup.chat()["metadata"].clone();
    metadata["workspaceId"] = json!("sandbox-sb1");
    coc_native_core::store::process_ops::update_process_json(
        &database,
        "c",
        &json!({ "metadata": metadata }).to_string(),
        &["metadata".into()],
    )
    .unwrap();
    coc_native_core::store::documents::Documents::new(database.clone(), "sandboxes")
        .unwrap()
        .put("_server", "sb1", "not JSON", 0)
        .unwrap();
    let reply =
        Reply { error: Some("boom".into()), text: "Partial reply".into(), ..Reply::default() };
    let ran = run(
        &setup,
        Start::First,
        "Hi",
        vec![(vec![Step::Text("Partial reply")], reply)],
        None,
        false,
        vec![],
    )
    .await;
    assert_eq!(ran.outcome, Outcome::Failed("boom".into()));
    assert_eq!(setup.last()["content"], "Partial reply");
    assert_eq!(setup.chat()["status"], "failed");
    assert_eq!(setup.chat()["error"], "boom");
    assert!(setup.chat()["endTime"].is_string());
    let outbox =
        coc_native_core::store::documents::Documents::new(database, "thread-run-outbox").unwrap();
    assert!(outbox.list("").unwrap().is_empty());
}

#[tokio::test]
async fn a_follow_up_that_fails_before_its_provider_stores_the_error() {
    let setup = follow_up_chat();
    let ask = ask(Start::FollowUp, "More");
    let node = Node::default();
    let end = TurnEnd::begin(&setup.chats, &node.serve().await, &ask, None).await;
    let paste = setup._data.path().join("paste.txt");
    std::fs::write(&paste, "long").unwrap();
    let error = Reply { error: Some("Model m9 is not available".into()), ..Reply::default() };
    // The settings were picked, the prompt failed: what was saved goes.
    let mut picked = settings(true);
    let saved = setup._data.path().join("attachments");
    std::fs::create_dir_all(saved.join("inner")).unwrap();
    picked.attachments_dir = Some(saved.to_str().unwrap().to_owned());
    let outcome = end.end(Some(&picked), None, error, false).await;
    assert_eq!(outcome, Outcome::Failed("Model m9 is not available".into()));
    let turn = setup.last();
    assert_eq!(
        (turn["turnIndex"].clone(), turn["content"].clone()),
        (json!(3), json!("Error: Model m9 is not available"))
    );
    assert_eq!(setup.chat()["status"], "failed");
    assert!(setup.performance().is_empty(), "the turn never began");
    assert!(!saved.exists(), "the turn's attachments are removed");
    assert!(paste.exists(), "no prompt, no pasted file of its own");
    assert!(setup.chats.live_turns().get("c").is_none(), "the live turn is over");
    let told = node.told();
    assert!(told.iter().all(|(name, body)| name == "chat-changed" && body["chatId"] == "c"));
    assert_eq!(told.len(), 2, "marked running, then settled");
}

#[tokio::test]
async fn a_turn_whose_settings_failed_ends_with_their_error() {
    let setup = follow_up_chat();
    let ask = ask(Start::FollowUp, "More");
    let end = TurnEnd::begin(&setup.chats, &Node::default().serve().await, &ask, None).await;
    let error = Reply { error: Some("No such model".into()), ..Reply::default() };
    let outcome = end.end(None, None, error, false).await;
    assert_eq!(outcome, Outcome::Failed("No such model".into()));
    assert_eq!(setup.last()["content"], "Error: No such model");
}

#[tokio::test]
async fn a_chat_that_cannot_be_read_fails_the_turn_with_nothing_written() {
    let setup = follow_up_chat();
    let mut ask = ask(Start::First, "Hi");
    ask.turn.process_id = "gone".into();
    let node = Node::default();
    let end = TurnEnd::begin(&setup.chats, &node.serve().await, &ask, None).await;
    assert_eq!(end.failed(), Some("Process not found: gone"));
    let turn = Prepared {
        ask: ask.clone(),
        settings: settings(false),
        prompt: Prompt::default(),
        tools: None,
    };
    end.event(&turn, Event::Session("s".into())).await;
    let outcome = end.end(None, None, Reply::default(), false).await;
    assert_eq!(outcome, Outcome::Failed("Process not found: gone".into()));
    assert!(setup.chats.live_turns().get("gone").is_none());
    assert!(node.told().is_empty());
}

#[tokio::test]
async fn a_strict_resume_must_keep_its_session() {
    let setup = follow_up_chat();
    let ask = ask(Start::FollowUp, "More");
    let end = TurnEnd::begin(&setup.chats, &Node::default().serve().await, &ask, None).await;
    let mut picked = settings(true);
    picked.strict_resume = true;
    let turn = Prepared { ask, settings: picked, prompt: Prompt::default(), tools: None };
    end.event(&turn, Event::Session("other".into())).await;
    let outcome = end.end(Some(&turn.settings), Some(&turn.prompt), answered("x"), false).await;
    assert_eq!(outcome, Outcome::Failed(STRICT_RESUME_MISMATCH.into()));
    let chat = setup.chat();
    assert_eq!(chat["sdkSessionId"], "s1", "the stopped session is kept");
    assert_eq!(chat["metadata"]["stoppedChatResume"]["reason"], "strict-resume-failed");
}

#[tokio::test]
async fn guard_decisions_keep_the_last_hundred() {
    let setup = follow_up_chat();
    let ask = ask(Start::FollowUp, "More");
    let end = TurnEnd::begin(&setup.chats, &Node::default().serve().await, &ask, None).await;
    let turn = Prepared { ask, settings: settings(true), prompt: Prompt::default(), tools: None };
    for n in 0..101 {
        let record = json!({ "ruleId": format!("r{n}"), "decision": "deny" });
        end.event(&turn, Event::Guarded(record)).await;
    }
    assert!(end.ending.as_ref().unwrap().moving().failure.is_none());
    let metadata = setup.chat()["metadata"].clone();
    let decisions = metadata["dangerousCommandGuard"]["decisions"].as_array().unwrap();
    assert_eq!((decisions.len(), decisions[0]["ruleId"].clone()), (100, json!("r1")));
    assert_eq!((metadata["type"].clone(), metadata["model"].clone()), (json!("chat"), json!("m1")));
}

#[tokio::test]
async fn compaction_reaches_the_live_turn_and_what_node_handles_is_left_alone() {
    let setup = follow_up_chat();
    let steps = vec![
        Step::Report(Event::Compaction(json!({ "id": "k1", "state": "running" }))),
        Step::Report(Event::Compaction(json!({ "id": "k1", "state": "done" }))),
        Step::Report(Event::BackgroundTasks(
            json!({ "backgroundAgents": [], "backgroundShells": [{ "id": "b" }], "backgroundTotalActive": 1, "backgroundWaitingForDrain": false }),
        )),
        Step::Report(Event::Tools(json!({ "tools": [] }))),
        Step::Report(Event::SignIn(json!({ "serverName": "x" }))),
    ];
    let ran =
        run(&setup, Start::FollowUp, "More", vec![(steps, answered("ok"))], None, false, vec![])
            .await;
    assert_eq!(ran.outcome, Outcome::Done(None));
    let last = setup.last();
    let compaction: Vec<&Value> =
        last["timeline"].as_array().unwrap().iter().filter(|i| i["type"] == "compaction").collect();
    assert_eq!(compaction.len(), 1);
    assert_eq!(compaction[0]["compaction"]["state"], "done");
    assert!(
        !ran.events.iter().any(|e| e["type"] == "background-tasks"),
        "background tasks are the runner's to hand to Node"
    );
    let database = setup.chats.get().unwrap();
    let inventories = database
        .prepare("SELECT name FROM sqlite_master WHERE name LIKE '%tool_inventor%'")
        .all(&coc_native_core::sqlite::Parameters::None)
        .unwrap();
    assert!(inventories.is_empty(), "the tool inventory is Node's");
}

/// A reply that is done but for a command left running is stored at once: the
/// final turn waits for the command.
#[tokio::test]
async fn a_finished_reply_is_stored_while_its_tasks_go_on() {
    let setup = follow_up_chat();
    let ask = ask(Start::FollowUp, "More");
    let end = TurnEnd::begin(&setup.chats, &Node::default().serve().await, &ask, None).await;
    let turn = Prepared { ask, settings: settings(true), prompt: Prompt::default(), tools: None };
    let tasks = |idle: bool| {
        Event::BackgroundTasks(json!({ "backgroundTotalActive": 1, "agentIdle": idle }))
    };
    end.event(&turn, tasks(true)).await;
    end.live().chunk("LEFT RUNNING.");
    end.event(&turn, tasks(false)).await;
    assert_ne!(setup.last()["content"], "LEFT RUNNING.", "the agent still works");
    end.event(&turn, tasks(true)).await;
    let last = setup.last();
    assert_eq!((&last["content"], &last["streaming"]), (&json!("LEFT RUNNING."), &json!(true)));
}

#[tokio::test]
async fn the_style_is_recorded_once_the_model_answered() {
    let setup = follow_up_chat();
    let style = Style {
        name: "concise".into(),
        block: Some("<chat-style>\nBe brief.\n</chat-style>".into()),
    };
    let paste = setup._data.path().join("paste.txt");
    std::fs::write(&paste, "long").unwrap();
    let prompt = Prompt {
        prompt: "More".into(),
        style: Some(style.clone()),
        paste_file: Some(paste.to_str().unwrap().to_owned()),
        ..Prompt::default()
    };
    let rounds = vec![(vec![Step::Text("Ok")], answered("Ok"))];
    let ran =
        run_with(&setup, Start::FollowUp, rounds, None, false, vec![], settings(true), prompt)
            .await;
    assert_eq!(ran.outcome, Outcome::Done(None));
    assert!(!paste.exists(), "the pasted message's file is removed");
    let turns = setup.turns();
    assert_eq!(turns[2]["content"], format!("{}\n\nMore", style.block.as_ref().unwrap()));
    let context = setup.chat()["metadata"]["chatStyleContext"].clone();
    assert_eq!(
        (context["style"].clone(), context["block"].clone()),
        (json!("concise"), json!(style.block))
    );
    assert_eq!(
        (context["turnIndex"].clone(), context["throughTurnIndex"].clone()),
        (json!(2), json!(2))
    );
    assert!(context["injectedAt"].is_string());
    let head = get_process_head_json(&setup.chats.get().unwrap(), "c", false).unwrap().unwrap();
    assert!(
        head.contains(r#""chatStyleContext":{"style":"concise","block":"<chat-style>"#),
        "in Node's key order: {head}"
    );

    // Recorded again for the default style, without a block; the message
    // keeps the block it has.
    let rounds = vec![(vec![Step::Text("Ok")], answered("Ok"))];
    let prompt = Prompt {
        prompt: "More".into(),
        style: Some(Style { name: "default".into(), block: None }),
        ..Prompt::default()
    };
    let ran =
        run_with(&setup, Start::FollowUp, rounds, None, false, vec![], settings(true), prompt)
            .await;
    assert_eq!(ran.outcome, Outcome::Done(None));
    let context = setup.chat()["metadata"]["chatStyleContext"].clone();
    assert_eq!(context["style"], "default");
    assert!(context.get("block").is_none());
    assert_eq!(setup.turns()[2]["content"], turns[2]["content"]);
}

#[tokio::test]
async fn a_failed_turn_records_no_style() {
    let setup = follow_up_chat();
    let prompt = Prompt {
        prompt: "More".into(),
        style: Some(Style { name: "concise".into(), block: Some("<b>".into()) }),
        ..Prompt::default()
    };
    let reply = Reply { error: Some("no".into()), ..Reply::default() };
    let ran = run_with(
        &setup,
        Start::FollowUp,
        vec![(vec![], reply)],
        None,
        false,
        vec![],
        settings(true),
        prompt,
    )
    .await;
    assert_eq!(ran.outcome, Outcome::Failed("no".into()));
    assert!(setup.chat()["metadata"].get("chatStyleContext").is_none());
    assert_eq!(setup.turns()[2]["content"], "More");
}

#[tokio::test]
async fn node_hears_of_each_write_of_the_chat() {
    let setup = follow_up_chat();
    let steps = vec![Step::Report(Event::Session("s2".into())), Step::Text("Hi")];
    let mut picked = settings(true);
    picked.session_id = None;
    let prompt = Prompt { prompt: "More".into(), ..Prompt::default() };
    let rounds = vec![(steps, Reply { session_id: Some("s2".into()), ..answered("Hi") })];
    let ran = run_with(&setup, Start::FollowUp, rounds, None, false, vec![], picked, prompt).await;
    assert_eq!(ran.outcome, Outcome::Done(None));
    let names: Vec<&str> = ran.told.iter().map(|(name, _)| name.as_str()).collect();
    assert_eq!(names, ["chat-changed"; 3], "running, the new session, the end");
    assert_eq!(ran.told[0].1, json!({ "chatId": "c", "change": "updated" }));
    assert_ne!(setup.last()["segmentId"], "seg-a", "a new session begins a new segment");
}

#[tokio::test]
async fn a_failed_write_fails_the_turn_naming_the_switch() {
    let setup = follow_up_chat();
    let database = setup.chats.get().unwrap();
    database.exec("CREATE VIEW turn_performance AS SELECT 1 AS id").unwrap();
    let ran = run(
        &setup,
        Start::FollowUp,
        "More",
        vec![(vec![Step::Text("ok")], answered("ok"))],
        None,
        false,
        vec![],
    )
    .await;
    let Outcome::Failed(message) = ran.outcome else { panic!("failed") };
    assert!(message.contains("COC_STORE_OWNER_SQLITE=server"), "{message}");
}

/// The follow-up turns Node's executor writes for scripted providers
/// (`packages/coc/test/server/executors/turn-end-golden.test.ts`), replayed
/// here: the stored turn, the chat row and the performance row must match.
mod golden {
    use super::*;

    const GOLDEN: &str = include_str!("../../tests/fixtures/turn_end/golden.json");
    const TIME_KEYS: [&str; 11] = [
        "timestamp",
        "startTime",
        "endTime",
        "boundAt",
        "startedAt",
        "firstOutputAt",
        "completedAt",
        "checkedAt",
        "capturedAt",
        "endedAt",
        "lastEventAt",
    ];
    const NUMBER_KEYS: [&str; 7] = [
        "durationMs",
        "ttftMs",
        "tpsGeneration",
        "tpsWall",
        "queueWaitMs",
        "generationMs",
        "wallMs",
    ];

    /// As the Node side's `normalize`: run-to-run times and ids become
    /// placeholders, and whole numbers compare as integers.
    fn normalize(value: &Value, key: &str) -> Value {
        match value {
            Value::Array(items) => Value::Array(items.iter().map(|v| normalize(v, "")).collect()),
            Value::Object(map) => {
                Value::Object(map.iter().map(|(k, v)| (k.clone(), normalize(v, k))).collect())
            }
            Value::Null => Value::Null,
            _ if TIME_KEYS.contains(&key) => json!("<time>"),
            _ if NUMBER_KEYS.contains(&key) => json!("<number>"),
            Value::String(text)
                if matches!(key, "id" | "segmentId" | "goalCheckId") && text.len() > 20 =>
            {
                json!("<id>")
            }
            Value::Number(n) => match n.as_f64() {
                Some(f) if f.fract() == 0.0 && f.abs() < 1e15 => json!(f as i64),
                _ => value.clone(),
            },
            _ => value.clone(),
        }
    }

    fn num(value: Option<f64>) -> Value {
        value.map_or(Value::Null, |n| json!(n))
    }

    fn row(record: &TurnPerformanceRecord) -> Value {
        json!({
            "id": record.id, "processId": record.process_id, "turnIndex": record.turn_index,
            "workspaceId": record.workspace_id, "provider": record.provider, "model": record.model,
            "effortTier": record.effort_tier, "mode": record.mode, "kind": record.kind,
            "enqueuedAt": record.enqueued_at, "startedAt": record.started_at,
            "firstOutputAt": record.first_output_at, "endedAt": record.ended_at,
            "ttftMs": num(record.ttft_ms), "queueWaitMs": num(record.queue_wait_ms),
            "generationMs": num(record.generation_ms), "wallMs": record.wall_ms,
            "inputTokens": num(record.input_tokens), "outputTokens": num(record.output_tokens),
            "totalTokens": num(record.total_tokens), "tpsGeneration": num(record.tps_generation),
            "tpsWall": num(record.tps_wall), "status": record.status,
        })
    }

    fn step(step: &Value, steers: &mut Vec<&'static str>, stop: &mut bool) -> Step {
        let text = |v: &Value| -> &'static str { Box::leak(v.as_str().unwrap().to_owned().into()) };
        if let Some(t) = step.get("text") {
            Step::Text(text(t))
        } else if let Some(tool) = step.get("tool") {
            Step::Tool(tool.clone())
        } else if let Some(session) = step.get("session") {
            Step::Report(Event::Session(session.as_str().unwrap().into()))
        } else if let Some(usage) = step.get("usage") {
            Step::Report(Event::Usage(usage.clone()))
        } else if let Some(id) = step.get("steer") {
            steers.push(text(id));
            Step::Steer(true)
        } else {
            *stop = true;
            Step::UntilStopped
        }
    }

    fn reply(reply: &Value) -> Reply {
        let text = |key: &str| reply[key].as_str().map(str::to_owned);
        Reply {
            error: if reply["success"] == true { None } else { text("error") },
            text: text("response").unwrap_or_default(),
            session_id: text("sessionId"),
            model: text("effectiveModel"),
            usage: reply.get("tokenUsage").cloned(),
            ..Reply::default()
        }
    }

    async fn replay(scenario: &Value) -> Value {
        let setup = follow_up_chat();
        let (mut steers, mut stop) = (Vec::new(), false);
        let rounds = scenario["rounds"]
            .as_array()
            .unwrap()
            .iter()
            .map(|round| {
                let steps = round["steps"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .map(|s| step(s, &mut steers, &mut stop))
                    .collect();
                (steps, reply(&round["reply"]))
            })
            .collect();
        let checker = scenario.get("checks").map(|checks| {
            let verdicts = checks.as_array().unwrap();
            let verdicts = verdicts.iter().map(|v| Ok(v.as_str().unwrap().to_owned())).collect();
            Arc::new(Checker(StdMutex::new(verdicts), StdMutex::default())) as Arc<dyn GoalChecker>
        });
        let message = scenario["message"].as_str().unwrap();
        // Node's model metadata names no efforts, so the turn ran without one.
        let mut settings = settings(true);
        settings.reasoning_effort = None;
        let prompt = Prompt { prompt: message.to_owned(), ..Prompt::default() };
        run_with(&setup, Start::FollowUp, rounds, checker, stop, steers, settings, prompt).await;
        json!({
            "turn": normalize(&setup.last(), ""),
            "chat": normalize(&setup.chat(), ""),
            "performance": normalize(&Value::Array(setup.performance().iter().map(row).collect()), ""),
        })
    }

    #[tokio::test]
    async fn turn_end_writes_what_node_writes() {
        let golden: Vec<Value> = serde_json::from_str(GOLDEN).unwrap();
        assert_eq!(golden.len(), 6);
        for scenario in &golden {
            let name = scenario["name"].as_str().unwrap();
            let got = replay(scenario).await;
            let expected = normalize(&scenario["expected"], "");
            for part in ["turn", "chat", "performance"] {
                assert_eq!(
                    got[part], expected[part],
                    "{name}: the {part} differs\n rust: {}\n node: {}",
                    got[part], expected[part]
                );
            }
        }
    }
}
