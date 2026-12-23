//! With `COC_STORE_OWNER_AGENT_TOOLS=server` agents call CoC's tools here. What
//! the tools do is tested in core; that both owners answer the same is coc's
//! `test/conformance/rust-front-agent-tools.conformance.test.ts`.

mod common;

use coc_native_core::sqlite::Database;
use coc_native_core::store::process_ops::insert_process_json;
use common::{Front, NodeAnswer};
use serde_json::{json, Value};

/// Node, which runs any tool it is asked for and knows one other operation.
fn node() -> [(&'static str, NodeAnswer); 2] {
    let result = json!({ "content": [{ "type": "text", "text": "from Node" }], "isError": false });
    let op = json!(json!({ "error": { "message": "the other server is off" } }).to_string());
    [("agent-tool-call", result.into()), ("agent-tool-op", op.into())]
}

fn tool(name: &str, context: Value) -> Value {
    json!({ "name": name, "description": name, "inputSchema": { "type": "object" }, "context": context })
}

/// An agent with the address and token its turn got.
struct Agent(Value);

impl Agent {
    async fn post(&self, path: &str, body: Value) -> (u16, Value) {
        let url = format!("{}{path}", self.0["endpoint"].as_str().unwrap());
        let token = self.0["token"].as_str().unwrap();
        let client = reqwest::Client::builder().no_proxy().build().unwrap();
        let sent = client.post(url).bearer_auth(token).body(body.to_string()).send().await;
        let Ok(answer) = sent else { return (0, Value::Null) };
        let status = answer.status().as_u16();
        (status, serde_json::from_str(&answer.text().await.unwrap()).unwrap())
    }

    /// The tool's text, or `error: ` and why it failed.
    async fn call(&self, name: &str, args: Value) -> String {
        let (_, result) = self.post("/call", json!({ "name": name, "arguments": args })).await;
        let text = result["content"][0]["text"].as_str().unwrap_or_default();
        if result["isError"] == true {
            format!("error: {text}")
        } else {
            text.to_owned()
        }
    }
}

struct Server {
    front: Front,
    _data: tempfile::TempDir,
}

impl Server {
    /// With one finished chat, `chat`.
    async fn start() -> Server {
        let data = tempfile::tempdir().unwrap();
        let front = Front::with_agent_tools(node()).await;
        front.store("sqlite/open", json!({ "dataDir": data.path() })).await;
        let database = Database::open(data.path().join("processes.db"), false).unwrap();
        let chat = json!({
            "id": "chat", "type": "chat", "status": "completed", "promptPreview": "Fix it",
            "startTime": "2026-01-02T03:04:05.000Z", "metadata": { "type": "chat", "workspaceId": "ws" },
        });
        insert_process_json(&database, &chat.to_string(), "[]").unwrap();
        front.node_got();
        Server { front, _data: data }
    }

    async fn register(&self, turn: &str, tools: Value) -> Agent {
        let body = json!({ "id": "r", "turn": turn, "tools": tools });
        Agent(self.front.store("agent_tools/register", body).await["result"].clone())
    }

    /// The queries and events Node got, by name.
    fn node_got(&self) -> Vec<String> {
        let got = self.front.node_got().into_iter();
        got.map(|(path, _)| path.rsplit('/').next().unwrap().to_owned()).collect()
    }
}

#[tokio::test]
async fn each_tool_runs_where_its_turn_registered_it() {
    let server = Server::start().await;
    let context = json!({ "processId": "chat" });
    let tools = json!([
        tool("request_decision", context),
        tool("search_conversations", json!({ "can": { "remoteSummaries": true } })),
        tool("ask_user", Value::Null),
    ]);
    let agent = server.register("one", tools).await;

    let (_, listed) = agent.post("/list", json!({})).await;
    let names: Vec<_> = listed["tools"].as_array().unwrap().iter().map(|t| &t["name"]).collect();
    assert_eq!(names, ["request_decision", "search_conversations", "ask_user"]);
    assert_eq!(listed["tools"][0].get("context"), None, "the agent never sees a tool's ids");

    let card = json!({
        "question": "Which?", "recommended": 0,
        "options": [{ "label": "A", "consequence": "a" }, { "label": "B", "consequence": "b" }],
    });
    let posted = agent.call("request_decision", card).await;
    let posted: Value = serde_json::from_str(&posted).unwrap();
    let id = posted["decision_id"].as_str().unwrap();
    assert_eq!(server.node_got(), ["chat-changed"], "the open pages hear of the card");

    assert_eq!(agent.call("ask_user", json!({})).await, "from Node");
    assert_eq!(server.node_got(), ["agent-tool-call"]);

    // Another server's chats: only Node reaches those, and its failure is final.
    let there = json!({ "title": "T", "workspaceId": "remote:s:w" });
    let answer = agent.call("search_conversations", there).await;
    assert!(answer.contains("the other server is off"), "{answer}");
    assert_eq!(server.node_got(), ["agent-tool-op"]);

    // The user's tap comes through Node and runs beside the tools.
    let tap = |context: Value| json!({ "tool": "decisions.answer", "args": { "id": id, "chosen": 1 }, "context": context });
    let answered = server.front.store("agent_tools/run", tap(json!({ "processId": "chat" }))).await;
    assert!(answered["result"]["ok"].as_str().unwrap().contains("Which?"), "{answered}");
    let again = server.front.store("agent_tools/run", tap(json!({ "processId": "chat" }))).await;
    assert!(again["result"]["error"].is_string(), "{again}");
    let missing = server.front.store("agent_tools/run", tap(json!({ "processId": "none" }))).await;
    assert_eq!(missing["result"]["error"], "chat none not found");
    let other = json!({ "tool": "send_message", "args": {}, "context": {} });
    let other = server.front.store("agent_tools/run", other).await;
    assert_eq!(other["error"]["code"], "invalid_argument");
}

#[tokio::test]
async fn tools_belong_to_the_running_turn() {
    let server = Server::start().await;
    let agent = server.register("one", json!([tool("react", json!({}))])).await;
    let thumb = || json!({ "emoji": "👍" });
    assert!(!agent.call("react", thumb()).await.starts_with("error"));
    assert_eq!(agent.call("pad_set", json!({})).await, "error: Unknown tool: pad_set");

    server.front.store("agent_tools/end", json!({ "id": "r", "turn": "one" })).await;
    let ended = "error: The turn has ended; cannot call tool \"react\"";
    assert_eq!(agent.call("react", thumb()).await, ended);

    // The next turn keeps the address and token; the last turn's end comes late.
    let next = json!({ "id": "r", "turn": "two", "tools": [tool("react", json!({}))] });
    server.front.store("agent_tools/replace", next.clone()).await;
    server.front.store("agent_tools/end", json!({ "id": "r", "turn": "one" })).await;
    assert!(!agent.call("react", thumb()).await.starts_with("error"));

    let stranger = Agent(json!({ "endpoint": agent.0["endpoint"], "token": "guess" }));
    assert_eq!(stranger.post("/list", json!({})).await.0, 401);
    server.front.store("agent_tools/unregister", json!({ "id": "r" })).await;
    assert_ne!(agent.post("/list", json!({})).await.0, 200);
    let gone = server.front.store("agent_tools/replace", next).await;
    assert_eq!(gone["error"]["code"], "not_found");
}

#[tokio::test]
async fn node_going_away_fails_the_call() {
    let server = Server::start().await;
    let agent = server.register("one", json!([tool("ask_user", Value::Null)])).await;
    server.front.set_node_down(true);
    let answer = agent.call("ask_user", json!({})).await;
    assert!(answer.starts_with("error: the CoC server did not answer"), "{answer}");
}
