mod follow_up;
mod plan_gate;

use coc_native_core::store::process_ops::register_workspace_json;
use coc_native_core::store::tool_inventory::read_inventory;

use super::*;
use crate::own_changes::OwnChanges;
use crate::own_queues::{OwnQueues, QueueOptions};

struct Server {
    turns: TurnStarts,
    queues: OwnQueues,
    _directory: tempfile::TempDir,
}

/// What a task's stream says.
struct Running {
    task: String,
    lines: mpsc::UnboundedReceiver<Value>,
}

impl Server {
    /// With the repo `repo`.
    fn new(config: &str) -> Self {
        let directory = tempfile::tempdir().unwrap();
        let data_dir = directory.path().to_str().unwrap().to_owned();
        let chats = ChatDatabase::default();
        chats.open(&data_dir).unwrap();
        let settings = LiveConfig::default();
        let config = Js::parse(config).unwrap();
        settings.open(&format!("{data_dir}/config.yaml"), Some(config)).unwrap();
        let repo = json!({ "id": "repo", "name": "repo", "rootPath": data_dir });
        register_workspace_json(&chats.get().unwrap(), &repo.to_string()).unwrap();
        let stores = Stores {
            queue: Some(TaskQueues::new(chats.clone())),
            chats: Some(chats),
            settings: Some(settings),
            mcp_sign_ins: Some(McpSignIns::default()),
            ..Default::default()
        };
        let changes = Arc::new(OwnChanges::new(data_dir.clone()));
        let places = TurnPlaces::new(&stores, &data_dir, changes);
        let providers = OwnProviders::new(&stores, data_dir.clone(), directory.path());
        let providers = Arc::new(providers);
        Self {
            turns: TurnStarts::new(&stores, &data_dir, places, providers).unwrap(),
            queues: OwnQueues::new(&stores, &data_dir, QueueOptions::default()).unwrap(),
            _directory: directory,
        }
    }

    /// Queue a chat and start its task.
    async fn start(&self, payload: Value, config: Value) -> String {
        let mut whole = json!({ "kind": "chat", "mode": "autopilot", "workspaceId": "repo" });
        whole.as_object_mut().unwrap().extend(payload.as_object().unwrap().clone());
        let task =
            json!({ "type": "chat", "priority": "normal", "payload": whole, "config": config });
        let id = self.queues.add(Js::from_value(&task)).await.unwrap().unwrap();
        self.turns.0.queues.make(1, "markStarted", &[Js::str(&*id)]).unwrap();
        id
    }

    fn run(&self, task: &str) -> Running {
        let (to, lines) = mpsc::unbounded_channel();
        let (turns, body) = (self.turns.clone(), json!({ "queue": 1, "task": task }));
        tokio::spawn(async move { turns.run(&body, to, |_| ()).await });
        Running { task: task.to_owned(), lines }
    }

    fn chat(&self, task: &str) -> Value {
        let database = self.turns.0.database().unwrap();
        let chat = get_process_json(&database, &format!("queue_{task}")).unwrap();
        serde_json::from_str(&chat.expect("a stored chat")).unwrap()
    }

    async fn ask(&self, name: &str, body: Value) {
        let answer = self.turns.answer(name, &body).await.unwrap().unwrap();
        assert_eq!(answer, Some(json!({})));
    }

    async fn event(&self, task: &str, event: Value) {
        self.ask("turn-event", json!({ "task": task, "event": event })).await;
    }
}

impl Running {
    async fn line(&mut self) -> Value {
        self.lines.recv().await.expect("another line")
    }

    async fn turn(&mut self) -> Value {
        let line = self.line().await;
        assert!(line["turn"].is_object(), "{line}");
        line["turn"].clone()
    }
}

#[tokio::test]
async fn a_new_chat_gets_its_first_message_and_hands_its_turn_over() {
    let server = Server::new(r#"{"defaultProvider":"claude"}"#);
    let payload = json!({ "prompt": "Fix the build", "customTitle": "Build" });
    let task = server.start(payload, json!({ "model": "opus" })).await;
    assert_eq!(server.chat(&task)["metadata"]["initialTurnPending"], true);
    let mut running = server.run(&task);
    let turn = running.turn().await;
    assert_eq!(turn["processId"], format!("queue_{task}"));
    let payload: Value = serde_json::from_str(turn["payload"].as_str().unwrap()).unwrap();
    assert_eq!(
        (&payload["provider"], &payload["prompt"]),
        (&json!("claude"), &json!("Fix the build"))
    );

    let chat = server.chat(&task);
    assert_eq!((&chat["status"], &chat["customTitle"]), (&json!("running"), &json!("Build")));
    let metadata = &chat["metadata"];
    assert_eq!((&metadata["provider"], &metadata["model"]), (&json!("claude"), &json!("opus")));
    assert!(metadata.get("initialTurnPending").is_none(), "{metadata}");
    let turns = chat["conversationTurns"].as_array().unwrap();
    assert_eq!(turns.len(), 1);
    assert_eq!(turns[0]["role"], "user");
    assert!(turns[0]["content"].as_str().unwrap().contains("Fix the build"));
    let of = server
        .turns
        .0
        .queues
        .read(Some(1), |queue| text(queue.tasks.task(&task).unwrap(), "processId").to_owned());
    assert_eq!(of, [format!("queue_{task}")]);

    server.event(&task, json!({ "kind": "prepared", "systemPrompt": "Be brief" })).await;
    assert_eq!(server.chat(&task)["metadata"]["systemPrompt"], "Be brief");
    let end = json!({ "outcome": "done", "response": "Fixed", "sessionId": "s" });
    server.ask("turn-ended", json!({ "task": task, "end": end })).await;
    let line = running.line().await;
    assert_eq!(line["outcome"], "done");
    let result: Value = serde_json::from_str(line["result"].as_str().unwrap()).unwrap();
    assert_eq!(result, json!({ "response": "Fixed", "sessionId": "s" }));
    assert!(running.lines.recv().await.is_none());
    // Later words about it change nothing.
    server.event(&task, json!({ "kind": "prepared", "systemPrompt": "Late" })).await;
    assert_eq!(server.chat(&task)["metadata"]["systemPrompt"], "Be brief");
}

/// A stored task whose own model its agent can't run fails with the text and
/// starts no turn; each agent names itself.
#[tokio::test]
async fn a_stored_chosen_model_the_agent_cannot_run_fails_the_task() {
    for (provider, agent, model) in [
        ("claude", "Claude", "no-such-model-xyz"),
        ("codex", "Codex", "claude-sonnet-4.6"),
        ("copilot", "Copilot", "claude-provider-default"),
    ] {
        let server = Server::new("{}");
        let payload = json!({ "prompt": "hi", "provider": provider });
        let task = server.start(payload, json!({ "model": model })).await;
        let mut running = server.run(&task);
        let line = running.line().await;
        let text = format!(
            "The model {model} can't be used with {agent}. Pick one of {agent}'s models, or leave the model out."
        );
        assert_eq!(line, json!({ "outcome": "failed", "message": text }), "{provider}");
    }
}

/// With auto routing the model stays on the task until the agent is picked;
/// an agent that can't run it then fails the task.
#[tokio::test]
async fn a_model_the_auto_picked_agent_cannot_run_fails_the_task() {
    let server = Server::new("{}");
    let routing = json!({ "requested": true, "selectedByAuto": true, "provider": "codex" });
    let payload = json!({
        "prompt": "hi", "provider": "codex", "context": { "autoProviderRouting": routing },
    });
    let task = server.start(payload, json!({ "model": "claude-sonnet-4.6" })).await;
    let line = server.run(&task).line().await;
    assert_eq!(line["outcome"], "failed");
    assert!(line["message"].as_str().unwrap().contains("with Codex"), "{line}");
}

/// A default nobody chose for this agent is skipped, and so is no model.
#[tokio::test]
async fn a_default_model_of_another_agent_is_skipped_and_the_chat_runs() {
    for (provider, config) in [
        ("codex", json!({ "model": "claude-sonnet-4.6", "modelIsDefault": true })),
        ("claude", json!({ "model": "gpt-5", "modelIsDefault": true })),
        ("claude", json!({ "model": "default" })),
        ("codex", json!({})),
    ] {
        let server = Server::new("{}");
        let task = server.start(json!({ "prompt": "hi", "provider": provider }), config).await;
        let mut running = server.run(&task);
        running.turn().await;
        assert!(server.chat(&task)["metadata"].get("model").is_none_or(Value::is_null));
    }
}

#[tokio::test]
async fn a_failed_turn_fails_its_chat() {
    let server = Server::new("{}");
    let task = server.start(json!({ "prompt": "hi" }), json!({})).await;
    let mut running = server.run(&task);
    running.turn().await;
    let end = json!({ "outcome": "failed", "message": "no answer" });
    server.ask("turn-ended", json!({ "task": running.task, "end": end })).await;
    assert_eq!(running.line().await, json!({ "outcome": "failed", "message": "no answer" }));
    let chat = server.chat(&task);
    assert_eq!((&chat["status"], &chat["error"]), (&json!("failed"), &json!("no answer")));
}

#[tokio::test]
async fn a_stopped_task_never_starts() {
    let server = Server::new("{}");
    let task = server.start(json!({ "prompt": "hi" }), json!({})).await;
    server.turns.0.queues.make(1, "cancelTask", &[Js::str(&*task)]).unwrap();
    assert_eq!(server.run(&task).line().await, json!({ "outcome": "cancelled" }));
}

#[tokio::test]
async fn lists_say_what_still_runs_beside_the_reply() {
    let server = Server::new("{}");
    let task = server.start(json!({ "prompt": "hi" }), json!({})).await;
    let mut running = server.run(&task);
    running.turn().await;
    let tasks = |active: u32| {
        let shells: Vec<Value> = (0..active)
            .map(|id| json!({ "id": id.to_string(), "description": "dev server" }))
            .collect();
        json!({ "kind": "backgroundTasks", "value": {
            "backgroundTotalActive": active, "agentIdle": true, "backgroundShells": shells,
        }})
    };
    server.event(&task, tasks(1)).await;
    let shown = server.chat(&task)["metadata"]["liveStatus"]["text"].clone();
    assert!(shown.as_str().is_some_and(|text| !text.is_empty()), "{shown}");
    server.event(&task, tasks(0)).await;
    assert!(server.chat(&task)["metadata"].get("liveStatus").is_none());
}

#[tokio::test]
async fn the_tools_of_a_turn_are_kept() {
    let server = Server::new("{}");
    let task = server.start(json!({ "prompt": "hi" }), json!({})).await;
    let mut running = server.run(&task);
    running.turn().await;
    let categories: Vec<Value> = ["builtin", "coc", "mcp"]
        .iter()
        .map(|source| json!({ "source": source, "status": "complete" }))
        .collect();
    let tools = json!({
        "version": 1, "provider": "copilot", "capturedAt": iso_from_millis(now_millis()),
        "truncated": false, "categories": categories,
        "tools": [{ "source": "builtin", "name": "bash" }],
    });
    server.event(&task, json!({ "kind": "tools", "value": tools })).await;
    let database = server.turns.0.database().unwrap();
    let kept = read_inventory(&database, "repo", &format!("queue_{task}")).unwrap();
    assert!(kept.is_some());
}

#[tokio::test]
async fn a_server_that_wants_a_sign_in_is_shown_when_the_settings_allow_it() {
    let asked = json!({ "kind": "signIn", "value": {
        "serverName": "mine", "serverUrl": "https://mine.example/mcp", "requestId": "auth-1",
    } });
    for on in [true, false] {
        let config = json!({ "mcpOauth": { "enabled": on } }).to_string();
        let server = Server::new(&config);
        let task = server.start(json!({ "prompt": "Look it up" }), json!({})).await;
        let mut running = server.run(&task);
        let turn = running.turn().await;
        assert_eq!(turn["signIns"], on);
        let chat = format!("queue_{task}");
        let live = server.turns.0.chats.live_turns().begin(&chat);
        let (_, mut lines) = live.follow();
        server.event(&task, asked.clone()).await;
        let kept = server.turns.0.sign_ins.as_ref().unwrap().list(&Default::default());
        assert_eq!(kept.len(), usize::from(on));
        assert_eq!(lines.try_recv().is_ok(), on);
        for entry in kept {
            assert_eq!((&*entry.id, &*entry.server_name), ("auth-1", "mine"));
            assert_eq!(entry.process_id.as_deref(), Some(&*chat));
            assert_eq!(entry.workspace_id.as_deref(), Some("repo"));
            assert_eq!(entry.original_message.as_deref(), Some("Look it up"));
        }
    }
}
