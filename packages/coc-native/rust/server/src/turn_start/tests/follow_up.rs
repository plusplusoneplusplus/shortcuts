use super::*;

const CHAT: &str = "queue_chat";

/// A server with a chat in `ask` mode that has one answered message.
fn server(more: Value) -> Server {
    let server = Server::new("{}");
    let mut chat = json!({
        "id": CHAT, "type": "chat", "promptPreview": "hi", "fullPrompt": "hi",
        "status": "completed", "startTime": "2026-01-01T00:00:00.000Z",
        "metadata": {
            "type": "chat", "workspaceId": "repo", "provider": "claude", "mode": "ask",
            "model": "opus",
        },
    });
    chat.as_object_mut().unwrap().extend(more.as_object().unwrap().clone());
    let database = server.turns.0.database().unwrap();
    insert_process_json(&database, &chat.to_string(), "[]").unwrap();
    for (role, content) in [("user", "hi"), ("assistant", "Hello")] {
        let turn = json!({
            "role": role, "content": content, "timestamp": "2026-01-01T00:00:00.000Z",
            "timeline": [],
        });
        append_turn(&database, CHAT, Js::from_value(&turn), "").unwrap();
    }
    server
}

fn message(prompt: &str, more: Value) -> Value {
    let mut payload = json!({ "processId": CHAT, "mode": "ask", "prompt": prompt });
    payload.as_object_mut().unwrap().extend(more.as_object().unwrap().clone());
    payload
}

fn waiting(id: &str, content: &str) -> Value {
    json!({
        "id": id, "content": content, "mode": "autopilot", "provider": "claude",
        "createdAt": "2026-01-02T00:00:00.000Z",
    })
}

impl Server {
    fn stored(&self) -> Value {
        self.chat("chat")
    }

    fn turns_of(&self) -> Vec<Value> {
        self.stored()["conversationTurns"].as_array().unwrap().clone()
    }

    fn set(&self, fields: Vec<(&'static str, Js)>) {
        update(&self.turns.0.database().unwrap(), CHAT, fields).unwrap();
    }

    async fn end(&self, running: &mut Running, end: Value) -> Value {
        self.ask("turn-ended", json!({ "task": running.task, "end": end })).await;
        running.line().await
    }

    /// Queue and run a later message, up to its turn.
    async fn send(&self, payload: Value) -> (Running, Value) {
        let mut running = self.run(&self.start(payload, json!({})).await);
        let turn = running.turn().await;
        (running, turn)
    }
}

fn payload_of(turn: &Value) -> Value {
    serde_json::from_str(turn["payload"].as_str().unwrap()).unwrap()
}

#[tokio::test]
async fn a_later_message_joins_its_chat_once_and_keeps_its_choices() {
    let server = server(json!({ "error": "earlier" }));
    let sent = message(
        "Now fix it",
        json!({ "relayRequestId": "r", "mode": "autopilot", "model": "sonnet" }),
    );
    let (mut running, turn) = server.send(sent.clone()).await;
    assert_eq!(turn["processId"], CHAT);
    // The turn learns what the chat was before.
    assert_eq!(
        (&turn["metadata"]["mode"], &turn["metadata"]["model"]),
        (&json!("ask"), &json!("opus"))
    );
    let payload = payload_of(&turn);
    assert_eq!(payload["provider"], "claude");
    assert_eq!(payload["historyCutoffTurnIndex"].as_f64(), Some(2.0));

    let chat = server.stored();
    assert_eq!(chat["status"], "running");
    let metadata = &chat["metadata"];
    assert_eq!(
        (&metadata["mode"], &metadata["previousMode"], &metadata["model"]),
        (&json!("autopilot"), &json!("ask"), &json!("sonnet"))
    );
    let turns = server.turns_of();
    assert_eq!(turns.len(), 3);
    assert_eq!((&turns[2]["role"], &turns[2]["content"]), (&json!("user"), &json!("Now fix it")));
    let of = server.turns.0.queues.read(Some(1), |queue| {
        let task = queue.tasks.task(&running.task).unwrap();
        (text(task, "processId").to_owned(), task.prop("payload").prop("historyCutoffTurnIndex"))
    });
    assert_eq!(of, [(CHAT.to_owned(), Js::Num(2.0))]);

    let prepared = json!({ "kind": "prepared", "chatEffort": "high" });
    server.event(&running.task, prepared).await;
    assert_eq!(server.stored()["metadata"]["reasoningEffort"], "high");
    server.event(&running.task, json!({ "kind": "prepared", "chatEffort": null })).await;
    assert!(server.stored()["metadata"].get("reasoningEffort").is_none());

    server.set(vec![("status", Js::str("completed"))]);
    let line = server.end(&mut running, json!({ "outcome": "done", "response": "Fixed" })).await;
    assert_eq!(line, json!({ "outcome": "done", "result": null }));

    // Sent again, as after a restart.
    server.send(sent).await;
    assert_eq!(server.turns_of().len(), 3);
}

#[tokio::test]
async fn a_first_turn_that_was_cut_off_goes_on_with_its_message() {
    let server = server(json!({ "status": "running" }));
    let (_running, turn) = server.send(message("hi", json!({ "historyCutoffTurnIndex": 0 }))).await;
    assert_eq!(payload_of(&turn)["historyCutoffTurnIndex"].as_f64(), Some(0.0));
    assert_eq!(server.turns_of().len(), 2);
}

#[tokio::test]
async fn a_message_that_waited_becomes_a_turn() {
    let shown = json!({ "displayContent": "shown", "images": ["data:image/png;base64,AA=="] });
    let mut first = waiting("m1", "sent");
    first.as_object_mut().unwrap().extend(shown.as_object().unwrap().clone());
    let server = server(json!({ "pendingMessages": [first, waiting("m2", "next")] }));
    let deferred = message("sent", json!({ "mode": "autopilot", "deferredMessage": first }));
    let (_running, turn) = server.send(deferred.clone()).await;
    let payload = payload_of(&turn);
    assert_eq!(payload["relayRequestId"], "pending:m1");
    assert_eq!(payload["historyCutoffTurnIndex"].as_f64(), Some(2.0));
    let chat = server.stored();
    assert_eq!(chat["pendingMessages"].as_array().unwrap().len(), 1);
    assert_eq!(chat["pendingMessages"][0]["id"], "m2");
    let turns = server.turns_of();
    assert_eq!(turns.len(), 3);
    assert_eq!((&turns[2]["content"], &turns[2]["mode"]), (&json!("shown"), &json!("autopilot")));
    assert_eq!(turns[2]["timestamp"], "2026-01-02T00:00:00.000Z");
    assert_eq!(turns[2]["images"], first["images"]);

    // Again: it is a turn already.
    let (_running, turn) = server.send(deferred).await;
    assert_eq!(payload_of(&turn)["historyCutoffTurnIndex"].as_f64(), Some(2.0));
    assert_eq!(server.turns_of().len(), 3);
}

#[tokio::test]
async fn a_message_that_was_removed_or_steered_gets_no_turn() {
    let server = server(json!({}));
    let deferred = |id| message("x", json!({ "deferredMessage": waiting(id, "x") }));
    let removed = json!({ "outcome": "done", "result": "\"Pending message removed\"" });
    let task = server.start(deferred("gone"), json!({})).await;
    assert_eq!(server.run(&task).line().await, removed);
    assert_eq!(server.stored()["status"], "completed");

    server.set(vec![("pendingMessages", Js::from_value(&json!([waiting("m", "x")])))]);
    let steered = json!({
        "role": "user", "content": "x", "timestamp": "2026-01-01T00:00:00.000Z",
        "timeline": [{
            "type": "steering", "steeringId": "m", "content": "x",
            "timestamp": "2026-01-01T00:00:00.000Z",
        }],
    });
    append_turn(&server.turns.0.database().unwrap(), CHAT, Js::from_value(&steered), "").unwrap();
    let task = server.start(deferred("m"), json!({})).await;
    assert_eq!(server.run(&task).line().await, removed);
    let left = &server.stored()["pendingMessages"];
    assert!(left.as_array().is_none_or(Vec::is_empty), "{left}");
    assert_eq!(server.turns_of().len(), 3);
}

#[tokio::test]
async fn a_timers_message_says_where_it_came_from() {
    let server = server(json!({}));
    let context = json!({ "source": "cron", "cronId": "c" });
    let payload = message("Look again", json!({ "mode": "autopilot", "context": context }));
    let (_running, _) = server.send(payload).await;
    let turns = server.turns_of();
    assert_eq!(turns.len(), 3);
    assert_eq!(turns[2]["turnSource"], context);
    assert_eq!(turns[2]["provider"], "claude");
    let content = turns[2]["content"].as_str().unwrap();
    // The chat was in another mode, so the message says which one it is now.
    assert!(content.contains("Look again") && content != "Look again", "{content}");
}

fn answered() -> Value {
    json!({ "pendingAskUserAnswer": {
        "questions": [{ "questionId": "q", "question": "Which?", "type": "text" }],
        "answers": [{ "questionId": "q", "answer": "Both", "skipped": false }],
        "answeredAt": "2026-01-02T00:00:00.000Z",
    }})
}

#[tokio::test]
async fn answers_go_on_with_their_chat_and_are_used_once() {
    let server = server(answered());
    let resume = message("", json!({ "context": { "askUserResume": true } }));
    let (mut running, _) = server.send(resume.clone()).await;
    let turns = server.turns_of();
    assert_eq!((turns.len(), &turns[2]["role"]), (3, &json!("user")));
    assert!(turns[2]["content"].as_str().unwrap().contains("Both"), "{}", turns[2]);
    // The turn reads them too.
    assert!(server.stored()["pendingAskUserAnswer"].is_object());
    let line = server.end(&mut running, json!({ "outcome": "failed", "message": "gone" })).await;
    let error =
        "We couldn't resume this conversation with your answer. Start a new turn to continue.";
    assert_eq!(line, json!({ "outcome": "failed", "message": error }));
    let chat = server.stored();
    assert_eq!((&chat["status"], &chat["error"]), (&json!("failed"), &json!(error)));
    assert!(chat.get("pendingAskUserAnswer").is_none(), "{chat}");

    let task = server.start(resume, json!({})).await;
    assert_eq!(server.run(&task).line().await, json!({ "outcome": "done", "result": null }));
    assert_eq!(server.stored()["status"], "failed");
}

#[tokio::test]
async fn an_answer_that_comes_while_the_first_one_is_worked_on_gets_the_next_turn() {
    let server = server(answered());
    let resume = message("", json!({ "context": { "askUserResume": true } }));
    let (mut running, _) = server.send(resume.clone()).await;
    let mut record = Js::from_value(&server.stored()["pendingAskUserAnswer"]);
    let mut answers = Js::from_value(&json!([
        { "questionId": "q", "answer": "Both", "skipped": false },
        { "questionId": "p", "question": "Port?", "answer": "8080", "skipped": false },
    ]));
    record.set("answers", answers.clone());
    server.set(vec![("pendingAskUserAnswer", record)]);
    server.end(&mut running, json!({ "outcome": "failed", "message": "gone" })).await;

    let left = &server.stored()["pendingAskUserAnswer"];
    if let Js::Arr(answers) = &mut answers {
        answers.remove(0);
    }
    assert_eq!(Js::from_value(&left["answers"]), answers);
    assert!(left.get("given").is_none(), "{left}");

    let (mut running, _) = server.send(resume).await;
    let turns = server.turns_of();
    let next = turns.last().unwrap()["content"].as_str().unwrap();
    assert!(next.contains("8080") && !next.contains("Both"), "{next}");
    server.end(&mut running, json!({ "outcome": "failed", "message": "gone" })).await;
    assert!(server.stored().get("pendingAskUserAnswer").is_none());
}

#[tokio::test]
async fn answers_whose_turn_was_cut_off_are_in_the_chat_once() {
    let server = server(answered());
    let resume = message("", json!({ "context": { "askUserResume": true } }));
    let (_cut_off, first) = server.send(resume.clone()).await;
    let turns = server.turns_of();
    let (_running, again) = server.send(resume).await;
    assert_eq!(server.turns_of(), turns);
    assert_eq!(payload_of(&again), payload_of(&first));
}

#[tokio::test]
async fn a_turn_that_failed_unseen_says_so_in_its_chat() {
    let server = server(json!({}));
    let (mut running, _) = server.send(message("go", json!({ "relayRequestId": "r" }))).await;
    let end = json!({ "outcome": "failed", "message": "no answer" });
    assert_eq!(server.end(&mut running, end.clone()).await, end);
    let chat = server.stored();
    assert_eq!((&chat["status"], &chat["error"]), (&json!("failed"), &json!("no answer")));
    let turns = server.turns_of();
    assert_eq!((turns.len(), &turns[3]["content"]), (4, &json!("Error: no answer")));

    // One that the turn stored is only passed on.
    let (mut running, _) = server.send(message("go", json!({ "relayRequestId": "s" }))).await;
    server.set(vec![("status", Js::str("failed")), ("error", Js::str("out of tokens"))]);
    let line = server.end(&mut running, json!({ "outcome": "done", "response": "" })).await;
    assert_eq!(line, json!({ "outcome": "failed", "message": "out of tokens" }));
    assert_eq!(server.turns_of().len(), 5);
}

#[tokio::test]
async fn a_message_that_cannot_run_fails_its_chat() {
    let server = server(json!({}));
    let gate = json!({ "prGate": { "url": "https://example.com/pull/1" } });
    let task = server.start(message("go", json!({})), gate).await;
    let line = server.run(&task).line().await;
    assert_eq!(line["outcome"], "failed");
    let message = line["message"].as_str().unwrap();
    assert!(message.contains("without Node"), "{message}");
    assert_eq!(server.turns_of()[2]["content"], format!("Error: {message}"));
    assert_eq!(server.stored()["status"], "failed");

    let missing = json!({ "processId": "queue_none", "prompt": "go" });
    let task = server.start(missing, json!({})).await;
    let line = server.run(&task).line().await;
    assert_eq!(line, json!({ "outcome": "failed", "message": "Process not found: queue_none" }));
}

#[tokio::test]
async fn a_message_that_was_stopped_first_stops_its_chat() {
    let server = server(json!({}));
    let files = server._directory.path().join("files");
    std::fs::create_dir(&files).unwrap();
    std::fs::write(files.join("notes.txt"), "x").unwrap();
    let payload = message("go", json!({ "imageTempDir": files.to_str().unwrap() }));
    let task = server.start(payload, json!({})).await;
    server.turns.0.queues.make(1, "cancelTask", &[Js::str(&*task)]).unwrap();
    assert_eq!(server.run(&task).line().await, json!({ "outcome": "cancelled" }));
    assert_eq!(server.stored()["status"], "cancelled");
    assert_eq!(server.turns_of().len(), 2);
    assert!(!files.exists());
}
