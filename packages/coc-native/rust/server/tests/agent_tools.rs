//! With `COC_STORE_OWNER_AGENT_TOOLS=server` agents call CoC's tools here. What
//! the tools do is tested in core; that both owners answer the same is coc's
//! `test/conformance/rust-front-agent-tools.conformance.test.ts`.

use crate::common;
use crate::common::{copilot_saying, Answers, Front, NodeAnswer};
use coc_native_core::sqlite::Database;
use coc_native_core::store::chat_pads::ChatPads;
use coc_native_core::store::process_ops::insert_process_json;
use serde_json::{json, Value};

/// Node, which runs any tool it is asked for, knows one other operation, and
/// says of a call to approve what its `emoji` stands for.
fn node() -> Answers {
    let result = json!({ "content": [{ "type": "text", "text": "from Node" }], "isError": false });
    let op = json!(json!({ "error": { "message": "the other server is off" } }).to_string());
    let approval = NodeAnswer::reply(|body| {
        let call: Value = serde_json::from_str(body).unwrap();
        let refusal = json!({ "content": [{ "type": "text", "text": "denied" }], "isError": true });
        let answer = match call["arguments"]["emoji"].as_str() {
            Some("👍") => json!({ "allowed": true }),
            Some("👎") => refusal,
            _ => json!({ "allowed": "true" }),
        };
        json!({ "result": answer }).to_string()
    });
    [
        ("agent-tool-call", result.into()),
        ("agent-tool-op", op.into()),
        ("agent-tool-approval", approval),
    ]
    .into()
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
    data: tempfile::TempDir,
}

impl Server {
    /// With one finished chat, `chat`.
    async fn start() -> Server {
        Self::beside(node()).await
    }

    async fn beside(node: Answers) -> Server {
        let data = tempfile::tempdir().unwrap();
        let front = Front::with_agent_tools(node).await;
        front.store("sqlite/open", json!({ "dataDir": data.path() })).await;
        let database = Database::open(data.path().join("processes.db"), false).unwrap();
        let chat = json!({
            "id": "chat", "type": "chat", "status": "completed", "promptPreview": "Fix it",
            "startTime": "2026-01-02T03:04:05.000Z", "metadata": { "type": "chat", "workspaceId": "ws" },
        });
        insert_process_json(&database, &chat.to_string(), "[]").unwrap();
        front.node_got();
        Server { front, data }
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
    let forget = json!({ "tool": "browser.forget", "args": {}, "context": { "browserKey": "k" } });
    let forgotten = server.front.store("agent_tools/run", forget).await;
    assert!(forgotten["result"]["error"].is_null(), "{forgotten}");
    let other = json!({ "tool": "send_message", "args": {}, "context": {} });
    let other = server.front.store("agent_tools/run", other).await;
    assert_eq!(other["error"]["code"], "invalid_argument");
}

#[tokio::test]
async fn the_pad_is_written_here() {
    let mut node = node();
    node.insert("agent-tool-op", json!("{}").into());
    let server = Server::beside(node).await;
    let context = json!({ "processId": "chat", "workspaceId": "ws" });
    let agent = server.register("one", json!([tool("pad_set", context)])).await;
    let set = |key: &str, value: &str| agent.call("pad_set", json!({ "key": key, "value": value }));
    for (key, value) in [("Incident", "1"), ("incident", "2"), ("Owner", "Ann")] {
        let said = set(key, value).await;
        assert!(!said.starts_with("error"), "{said}");
    }
    let long = set(&"k".repeat(65), "v").await;
    assert!(long.contains("64"), "{long}");
    assert!(server.node_got().iter().all(|name| name == "agent-tool-op"), "only the page is told");

    let database = Database::open(server.data.path().join("processes.db"), false).unwrap();
    let pads = ChatPads::new(database, server.data.path().to_string_lossy()).unwrap();
    let pad = pads.get("ws", "chat").ok().unwrap();
    let pad: Value = serde_json::from_str(&pad.stringify().unwrap()).unwrap();
    let rows = pad["rows"].as_array().unwrap().iter();
    let rows: Vec<_> =
        rows.map(|row| json!([row["key"], row["value"], row["updatedBy"]])).collect();
    assert_eq!(rows, [json!(["Incident", "2", "ai"]), json!(["Owner", "Ann", "ai"])]);
}

#[tokio::test]
async fn a_judgment_is_asked_of_copilot_here() {
    let good = json!({ "answers": { "ok": { "type": "noul", "value": 0.9 } } }).to_string();
    let launch = json!({ "error": "not set up" });
    let cases = [
        (copilot_saying(&good), "\"value\":0.9"),
        (copilot_saying("I think so"), "DECISION_INVALID_OUTPUT"),
        (
            json!({ "transport": "sdk", "launch": launch }).into(),
            "Copilot is unavailable: not set up",
        ),
    ];
    for (copilot, expected) in cases {
        let mut node = node();
        node.insert("copilot-transform", copilot);
        let server = Server::beside(node).await;
        let folder = json!({ "workingDirectory": server.data.path() });
        let agent = server.register("one", json!([tool("system_one", folder)])).await;
        let args = json!({
            "sources": [{ "text": "All 12 tests pass." }],
            "questions": { "ok": { "type": "noul", "instructions": "Do the tests pass?" } },
        });
        let said = agent.call("system_one", args).await;
        assert!(said.contains(expected), "{said}");
        assert!(server.node_got().iter().all(|name| name == "copilot-transform"));
    }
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
async fn the_web_is_searched_here_with_the_saved_key() {
    let server = Server::start().await;
    let (tavily, asked) = common::node_answering([]).await;
    let base = format!("http://{}/", tavily.addr);
    let context = |base: &str| json!({ "timeoutMs": 5000, "baseUrl": base });
    let search = |base: &str| tool("tavily_web_search", context(base));
    let agent = server.register("one", json!([search(&base)])).await;
    let query = || json!({ "query": "zebras" });
    let answer = agent.call("tavily_web_search", query()).await;
    assert!(answer.contains("Tavily API key not configured"), "{answer}");

    let providers = json!({ "providers": { "tavily": { "apiKey": "tvly-secret" } } });
    std::fs::write(server.data.path().join("providers.json"), providers.to_string()).unwrap();
    let answer = agent.call("tavily_web_search", query()).await;
    assert!(answer.contains(r#""query":"zebras""#), "{answer}");
    let (path, body) = asked.lock().unwrap().pop().unwrap();
    let body: Value = serde_json::from_str(&body).unwrap();
    assert_eq!((path.as_str(), &body["api_key"]), ("/search", &json!("tvly-secret")));

    // Nobody listens there.
    let gone = json!({ "id": "r", "turn": "two", "tools": [search("http://127.0.0.1:1")] });
    server.front.store("agent_tools/replace", gone).await;
    let answer = agent.call("tavily_web_search", query()).await;
    assert!(answer.contains("Tavily request error: fetch failed"), "{answer}");
    assert_eq!(server.node_got(), [] as [&str; 0], "Node is never asked, nor told the key");
}

#[tokio::test]
async fn a_slow_web_search_times_out() {
    let server = Server::start().await;
    let providers = json!({ "providers": { "tavily": { "apiKey": "k" } } });
    std::fs::write(server.data.path().join("providers.json"), providers.to_string()).unwrap();
    // Accepts, never answers.
    let silent = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let base = format!("http://{}", silent.local_addr().unwrap());
    let context = json!({ "timeoutMs": 100, "baseUrl": base });
    let agent = server.register("one", json!([tool("tavily_web_search", context)])).await;
    let answer = agent.call("tavily_web_search", json!({ "query": "q" })).await;
    assert!(answer.contains("Tavily request timed out after 100ms"), "{answer}");
}

#[tokio::test]
async fn a_tool_to_approve_runs_here_only_after_a_clear_yes() {
    let server = Server::start().await;
    let approved = |name: &str, context: Value| {
        let mut tool = tool(name, context);
        tool["approval"] = json!(true);
        tool
    };
    let tools = json!([approved("react", json!({})), approved("ask_user", Value::Null)]);
    let agent = server.register("one", tools).await;
    let react = |emoji: &str| agent.call("react", json!({ "emoji": emoji }));

    assert!(!react("👍").await.starts_with("error"));
    let asked = server.front.node_got();
    let asked: Value = serde_json::from_str(&asked[0].1).unwrap();
    assert_eq!((&asked["turn"], &asked["name"]), (&json!("one"), &json!("react")));
    assert_eq!(asked["arguments"], json!({ "emoji": "👍" }), "what the user is shown is what runs");

    assert_eq!(react("👎").await, "error: denied");
    let unclear = "error: the CoC server did not say whether the call may run";
    assert_eq!(react("🎉").await, unclear);

    // Node settles its own tools as it runs them.
    server.front.node_got();
    assert_eq!(agent.call("ask_user", json!({})).await, "from Node");
    assert_eq!(server.node_got(), ["agent-tool-call"]);

    server.front.set_node_down(true);
    assert!(react("👍").await.starts_with("error: the CoC server did not answer"));
}

#[tokio::test]
async fn node_going_away_fails_the_call() {
    let server = Server::start().await;
    let agent = server.register("one", json!([tool("ask_user", Value::Null)])).await;
    server.front.set_node_down(true);
    let answer = agent.call("ask_user", json!({})).await;
    assert!(answer.starts_with("error: the CoC server did not answer"), "{answer}");
}
