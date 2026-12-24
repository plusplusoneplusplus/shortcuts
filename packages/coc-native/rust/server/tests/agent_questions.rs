//! The cards an agent posts with `ask_user` when they are kept here: what is
//! stored with the chat, what Node is told, and what a restart leaves. That
//! both owners answer an agent the same is coc's
//! `test/conformance/rust-front-chat-turns.conformance.test.ts`.

mod common;

use coc_native_core::store::process_ops::{get_process_json, insert_process_json};
use coc_server::agent_tools::AgentTools;
use coc_server::chat_database::ChatDatabase;
use coc_server::stores::Stores;
use common::{Answers, Front, NodeAnswer};
use serde_json::{json, Value};

struct Server {
    front: Front,
    chats: ChatDatabase,
    _data: tempfile::TempDir,
}

/// A chat that waits for an old card and an old approval, on a Node that says
/// `turn` of its turn and answers a wait with `red`.
async fn start(turn: Value, shows: bool) -> Server {
    let data = tempfile::tempdir().unwrap();
    let chats = ChatDatabase::default();
    chats.open(data.path().to_str().unwrap()).unwrap();
    let chat = json!({
        "id": "chat", "type": "chat", "status": "running", "promptPreview": "",
        "startTime": "2026-01-01T00:00:00.000Z",
        "metadata": { "type": "chat", "workspaceId": "ws", "pad": { "kept": true } },
        "pendingAskUser": [
            { "batchId": "old", "questionId": "o", "question": "Old?", "type": "text", "detached": true },
            { "batchId": "held", "questionId": "h", "question": "Run it?", "type": "select" },
        ],
    });
    insert_process_json(&chats.get().unwrap(), &chat.to_string(), "[]").unwrap();
    let tools = AgentTools::new(
        chats.clone(),
        Default::default(),
        None,
        Default::default(),
        Default::default(),
    );
    let stores =
        Stores { chats: Some(chats.clone()), agent_tools: Some(tools), ..Stores::default() };
    let node = NodeAnswer::reply(move |body| {
        let request = op_of(&serde_json::from_str(body).unwrap());
        let answer = match request["op"].as_str().unwrap() {
            "askUser.turn" => json!({ "ok": turn }),
            "askUser.wait" => json!({ "ok": "red" }),
            _ if shows => json!({ "ok": null }),
            _ => json!({ "error": { "message": "gone", "name": "Error" } }),
        };
        json!({ "result": answer.to_string() }).to_string()
    });
    let front =
        Front::start_with("CHAT_SERVICE", stores, Answers::from([("agent-tool-op", node)]), None)
            .await;
    front.node_got();
    Server { front, chats, _data: data }
}

fn turn() -> Value {
    json!({ "canClose": true, "sensitive": true, "interactive": true, "turnIndex": 3 })
}

fn op_of(body: &Value) -> Value {
    serde_json::from_str(body["request"].as_str().unwrap()).unwrap()
}

impl Server {
    async fn ask(&self, args: Value) -> Value {
        let tool = json!({
            "name": "ask_user", "description": "", "inputSchema": { "type": "object" },
            "context": { "processId": "chat" },
        });
        let body = json!({ "id": "c", "turn": "t", "tools": [tool] });
        let made = self.front.store("agent_tools/register", body).await["result"].clone();
        let client = reqwest::Client::builder().no_proxy().build().unwrap();
        let sent = client
            .post(format!("{}/call", made["endpoint"].as_str().unwrap()))
            .bearer_auth(made["token"].as_str().unwrap())
            .body(json!({ "name": "ask_user", "arguments": args }).to_string())
            .send()
            .await
            .unwrap();
        let answer: Value = serde_json::from_str(&sent.text().await.unwrap()).unwrap();
        let text = answer["content"][0]["text"].as_str().unwrap();
        serde_json::from_str(text).unwrap_or_else(|_| json!(text))
    }

    fn chat(&self) -> Value {
        let chat = get_process_json(&self.chats.get().unwrap(), "chat").unwrap().unwrap();
        serde_json::from_str(&chat).unwrap()
    }

    /// The operations Node was asked for, with their first argument.
    fn node_did(&self) -> Vec<(String, Value)> {
        let bodies = self.front.node_got().into_iter();
        let bodies = bodies.filter_map(|(_, body)| serde_json::from_str::<Value>(&body).ok());
        let ops = bodies.filter(|body| body["request"].is_string()).map(|body| op_of(&body));
        ops.map(|op| (op["op"].as_str().unwrap().to_owned(), op["args"][0].clone())).collect()
    }
}

fn color() -> Value {
    json!({ "questions": [{
        "question": "Which color?", "type": "select",
        "options": [{ "value": "red", "label": "Red" }, { "value": "blue", "label": "Blue" }],
    }] })
}

#[tokio::test]
async fn a_posted_card_waits_beside_the_earlier_ones() {
    let server = start(turn(), true).await;
    let posted = server.ask(color()).await;
    assert_eq!(posted["status"], "posted", "{posted}");
    let chat = server.chat();
    let open = chat["pendingAskUser"].as_array().unwrap();
    assert_eq!(open.len(), 2, "{open:?}");
    assert_eq!(open[0]["questionId"], "o");
    assert_eq!(open[1]["questionId"], posted["questionIds"][0]);
    assert_eq!((&open[1]["detached"], &open[1]["turnIndex"]), (&json!(true), &json!(3)));
    assert_eq!(chat["metadata"]["pad"]["kept"], true);
    let told = server.node_did();
    assert_eq!(told[1].0, "askUser.posted");
    assert_eq!(told[1].1[0]["question"], "Which color?");
    assert_eq!(told[1].1[0].get("detached"), None);
}

#[tokio::test]
async fn a_card_that_node_could_not_show_is_still_posted_once() {
    let server = start(turn(), false).await;
    assert_eq!(server.ask(color()).await["status"], "posted");
    assert_eq!(server.chat()["pendingAskUser"].as_array().unwrap().len(), 2);
}

#[tokio::test]
async fn an_answer_given_in_chat_closes_its_question_and_is_noted() {
    let server = start(turn(), true).await;
    let close = |answer: &str| json!({ "close": [{ "questionId": "o", "answer": answer }] });
    // Without the user's words the question stays.
    let kept = server.ask(close(" ")).await;
    assert_eq!(kept["keptOpen"], json!(["o"]));
    assert_eq!(server.chat()["pendingAskUser"].as_array().unwrap().len(), 2);

    let closed = server.ask(close("Yes")).await;
    assert_eq!(closed["closed"][0]["answer"], "Yes", "{closed}");
    let chat = server.chat();
    assert_eq!(chat["pendingAskUser"].as_array().unwrap().len(), 1);
    let note = &chat["metadata"]["askUserAnswers"][0];
    assert_eq!((&note["batchId"], &note["answer"]), (&json!("old"), &json!("Yes")));
    assert_eq!((&note["inChat"], &note["card"]["question"]), (&json!(true), &json!("Old?")));
    assert_eq!(chat["metadata"]["pad"]["kept"], true);
    let shown: Vec<_> =
        server.node_did().into_iter().filter(|(op, _)| op == "askUser.closed").collect();
    assert_eq!(shown.len(), 1);
    assert_eq!(server.ask(close("Yes")).await["notFound"], json!(["o"]));
}

#[tokio::test]
async fn a_secret_is_asked_for_in_node_and_nobody_there_posts_nothing() {
    let server = start(turn(), true).await;
    let secret = json!({ "questions": [{
        "question": "Cookie?", "type": "sensitive-input", "sink": "browser.cookies",
        "sinkArgs": { "domain": "example.com" },
    }] });
    assert_eq!(server.ask(secret).await, "red");
    assert_eq!(server.chat()["pendingAskUser"].as_array().unwrap().len(), 2);

    let away = json!({ "canClose": true, "interactive": false, "turnIndex": 3 });
    let server = start(away, true).await;
    assert_eq!(server.ask(color()).await[0]["reason"], "unavailable");
    let did: Vec<_> = server.node_did().into_iter().map(|(op, _)| op).collect();
    assert_eq!(did, ["askUser.turn"]);
    let wrong = server.ask(json!({ "questions": [] })).await;
    assert!(wrong.as_str().unwrap().contains("at least one question"), "{wrong}");
}
