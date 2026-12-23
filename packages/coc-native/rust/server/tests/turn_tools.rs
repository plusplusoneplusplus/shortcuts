//! CoC's tools and approval cards of a turn that runs here. That Node offers
//! the tools of its own turns is tested in coc
//! (`test/server/executors/front-turn-tools.test.ts`).

mod common;

use coc_server::agent_tools::AgentTools;
use coc_server::chat_database::ChatDatabase;
use coc_server::chat_turns::{Ask, CocTools, Settings};
use coc_server::rpc::Upstream;
use coc_server::turn_guard::Decision;
use coc_server::turn_tools::{self, TurnTools};
use coc_server::turns::Turn;
use common::{node_answering, NodeAnswer, Seen};
use serde_json::{json, Value};

struct Setup {
    node: Upstream,
    agent: AgentTools,
    seen: Seen,
}

/// Node, which answers `built` for a turn's tools and `decision` to an approval.
async fn setup(built: Value, decision: Value) -> Setup {
    let result = json!({ "content": [{ "type": "text", "text": "ran" }], "isError": false });
    let (node, seen) = node_answering([
        ("turn-tools", NodeAnswer::from(built)),
        ("turn-approval", decision.into()),
        ("agent-tool-call", result.into()),
    ])
    .await;
    let agent = AgentTools::new(ChatDatabase::default());
    agent.connect(&node);
    Setup { node, agent, seen }
}

fn built() -> Value {
    json!({
        "tools": [{ "name": "ask_user", "description": "Asks", "inputSchema": { "type": "object" } }],
        "overrides": ["ask_user"],
        "told": {
            "names": ["ask_user"], "guidance": "Ask.", "canvasExtensions": null, "threadsDigest": "",
        },
    })
}

fn ask() -> Ask {
    let payload = json!({ "prompt": "Hi", "workspaceId": "r", "images": ["data:"] });
    let turn = Turn {
        queue: 1,
        task_id: "task".into(),
        attempt: 1,
        process_id: "chat".into(),
        repo_id: "r".into(),
        root_path: "/repo".into(),
        task_type: "chat".into(),
        kind: "chat".into(),
        provider: String::new(),
        timeout_ms: None,
        payload: payload.to_string(),
        config: "{}".into(),
    };
    Ask::new(turn, json!({})).unwrap()
}

fn settings() -> Settings {
    Settings {
        provider: "claude".into(),
        chat_mode: "ask".into(),
        working_directory: "/repo".into(),
        attended: true,
        ..Settings::default()
    }
}

impl Setup {
    async fn open(&self, settings: &Settings) -> Result<TurnTools, String> {
        turn_tools::open(&self.node, &self.agent, &ask(), settings).await
    }

    /// The bodies Node got under `name`, once there are `count`.
    async fn got(&self, name: &str, count: usize) -> Vec<Value> {
        for _ in 0..500 {
            let seen = self.seen.lock().unwrap().clone();
            let of_name = seen.iter().filter(|(path, _)| path.rsplit('/').next() == Some(name));
            let bodies: Vec<_> =
                of_name.map(|(_, body)| serde_json::from_str(body).unwrap()).collect();
            if bodies.len() >= count {
                return bodies;
            }
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
        panic!("Node never got {count} {name}");
    }
}

/// The agent calls `ask_user`: what came back, or `None` when it is not let in.
async fn call(tools: &CocTools) -> Option<String> {
    let client = reqwest::Client::builder().no_proxy().build().unwrap();
    let body = json!({
        "jsonrpc": "2.0", "id": 1, "method": "tools/call",
        "params": { "name": "ask_user", "arguments": {} },
    });
    let accept = "application/json, text/event-stream";
    let request = client.post(&tools.url).bearer_auth(&tools.token).header("accept", accept);
    let answer = request.json(&body).send().await.ok()?;
    answer.error_for_status().ok()?.text().await.ok()
}

#[tokio::test]
async fn the_agent_gets_the_tools_node_built_until_the_turn_ends() {
    let setup = setup(built(), Value::Null).await;
    let open = setup.open(&settings()).await.unwrap();
    assert_eq!(open.told.names, ["ask_user"]);
    assert_eq!(open.told.guidance, "Ask.");

    let asked = &setup.got("turn-tools", 1).await[0];
    let request = json!({
        "chatId": "chat", "taskId": "task", "first": true, "provider": "claude", "mode": "ask",
        "payload": { "prompt": "Hi", "workspaceId": "r" },
        "workingDirectory": "/repo", "sessionCarriesHistory": false,
    });
    assert_eq!(asked["request"], request);

    let tools = open.tools.clone().unwrap();
    assert_eq!((&tools.names, &tools.overrides), (&open.told.names, &vec!["ask_user".to_owned()]));
    let answer = call(&tools).await.unwrap();
    assert!(answer.contains("ran"), "{answer}");
    assert_eq!(setup.got("agent-tool-call", 1).await[0]["turn"], asked["turn"]);

    open.answered();
    drop(open);
    let ended = json!({ "turn": asked["turn"], "outcome": "answered" });
    assert_eq!(setup.got("turn-tools-ended", 1).await, [ended]);
    assert_eq!(call(&tools).await, None);
}

#[tokio::test]
async fn a_warm_agent_keeps_its_address_and_has_no_tools_between_turns() {
    let setup = setup(built(), Value::Null).await;
    let warm = Settings { keep_warm: true, ..settings() };
    let first = setup.open(&warm).await.unwrap();
    let before = first.tools.clone().unwrap();
    drop(first);
    let idle = call(&before).await.unwrap();
    assert!(!idle.contains("ran"), "{idle}");

    let second = setup.open(&warm).await.unwrap();
    let after = second.tools.as_ref().unwrap();
    assert_eq!((&after.url, &after.token), (&before.url, &before.token));
    assert!(call(&before).await.unwrap().contains("ran"));
}

#[tokio::test]
async fn only_a_yes_from_the_user_lets_a_command_run() {
    let command = json!({ "kind": "dangerous-command", "command": "rm -rf /" });
    for (answer, decision) in [
        (json!("approve-once"), Decision::ApproveOnce),
        (json!("approve-session"), Decision::ApproveSession),
        (json!("deny"), Decision::Deny),
        (Value::Null, Decision::Deny),
    ] {
        let setup = setup(built(), answer).await;
        let open = setup.open(&settings()).await.unwrap();
        assert_eq!(open.approver.as_ref().unwrap().ask(&command).await, Ok(decision));
        assert_eq!(setup.got("turn-approval", 1).await[0]["request"], command);
    }

    // Node has gone away.
    let setup = setup(built(), json!("approve-once")).await;
    let open = setup.open(&settings()).await.unwrap();
    let gone = Upstream { addr: "127.0.0.1:1".parse().unwrap(), ..setup.node.clone() };
    let lost = turn_tools::approver(&gone, "turn");
    assert!(lost.ask(&command).await.is_err());
    drop(open);

    let alone = Settings { attended: false, ..settings() };
    assert!(setup.open(&alone).await.unwrap().approver.is_none(), "nobody can answer");
}

#[tokio::test]
async fn a_turn_without_its_tools_does_not_start() {
    let refused = setup(json!({ "error": "Not this kind of chat yet." }), Value::Null).await;
    assert_eq!(refused.open(&settings()).await.err().unwrap(), "Not this kind of chat yet.");
    assert_eq!(refused.got("turn-tools-ended", 1).await[0]["outcome"], "stopped");

    let broken = setup(json!({ "tools": 1 }), Value::Null).await;
    let error = broken.open(&settings()).await.err().unwrap();
    assert!(error.starts_with("CoC's tools are not available: "), "{error}");
}

#[tokio::test]
async fn a_turn_may_have_no_tools() {
    let none = json!({ "tools": [], "overrides": [], "told": {} });
    let setup = setup(none, Value::Null).await;
    assert!(setup.open(&settings()).await.unwrap().tools.is_none());
}
