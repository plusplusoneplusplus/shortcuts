//! CoC's tools and approval cards of a turn that runs here. That Node offers
//! the tools of its own turns is tested in coc
//! (`test/server/executors/front-turn-tools.test.ts`).

mod common;

use coc_base::CancellationToken;
use coc_native_core::comments::stored::{StoredComments, StoredKind};
use coc_native_core::comments::JsJson;
use coc_native_core::ralph::json::Js;
use coc_server::agent_tools::AgentTools;
use coc_server::chat_database::ChatDatabase;
use coc_server::chat_turns::{Ask, CocTools, Settings};
use coc_server::mcp_client::McpClients;
use coc_server::rpc::Upstream;
use coc_server::turn_guard::Decision;
use coc_server::turn_tools::{self, TurnTools};
use coc_server::turns::Turn;
use common::{node_answering, NodeAnswer, Seen};
use serde_json::{json, Value};

struct Setup {
    node: Upstream,
    agent: AgentTools,
    chats: ChatDatabase,
    mcp: McpClients,
    seen: Seen,
}

/// Node, which answers `built` for a turn's tools and `decision` to an approval.
async fn setup(built: Value, decision: Value) -> Setup {
    let result = json!({ "content": [{ "type": "text", "text": "ran" }], "isError": false });
    // A script's call.
    let line = |body: &str| {
        let call: Value = serde_json::from_str(body).unwrap();
        let text = call["arguments"]["text"].as_str().unwrap_or("nothing").to_owned();
        let failed = call["name"] == "fail";
        json!({ "content": [{ "type": "text", "text": text }], "isError": failed }).to_string()
            + "\n"
    };
    // Yes to a script that says so, and to a thumbs up.
    let approval = |body: &str| {
        let answer = match body.contains("yes") || body.contains("👍") {
            true => json!({ "allowed": true }),
            false => json!({ "content": [{ "type": "text", "text": "denied" }], "isError": true }),
        };
        json!({ "result": answer }).to_string()
    };
    let (node, seen) = node_answering([
        ("turn-tools", NodeAnswer::from(built)),
        ("turn-approval", decision.into()),
        ("agent-tool-call", result.into()),
        ("agent-script-call", NodeAnswer::reply(line)),
        ("agent-tool-approval", NodeAnswer::reply(approval)),
        ("agent-tool-op", json!(r#"{"ok":"scope"}"#).into()),
    ])
    .await;
    let (chats, mcp) = (ChatDatabase::default(), McpClients::default());
    let agent =
        AgentTools::new(chats.clone(), mcp.clone(), None, Default::default(), Default::default());
    agent.connect(&node);
    Setup { node, agent, chats, mcp, seen }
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
        self.open_until(settings, &CancellationToken::new()).await
    }

    async fn open_until(
        &self,
        settings: &Settings,
        stop: &CancellationToken,
    ) -> Result<TurnTools, String> {
        turn_tools::open(&self.node, &self.agent, &ask(), settings, stop).await
    }

    /// A turn that resolves the comments `context` names; its agent marks
    /// `marks`. Answers what Node was told of comments.
    async fn resolve(&self, context: &Value, marks: &[&str], answered: bool) -> Vec<Value> {
        let before = self.seen.lock().unwrap().len();
        let mut ask = ask();
        ask.payload["context"] = context.clone();
        let (settings, stop) = (settings(), CancellationToken::new());
        let open = turn_tools::open(&self.node, &self.agent, &ask, &settings, &stop).await;
        let open = open.unwrap();
        for id in marks {
            let arguments = json!({ "commentId": id, "summary": "Done" });
            let tools = open.tools.as_ref().unwrap();
            let answer = call_tool(tools, "resolve_comment", arguments).await.unwrap();
            assert!(
                answer.contains("resolved") && !answer.contains(r#""isError":true"#),
                "{answer}"
            );
        }
        if answered {
            open.answered();
        }
        drop(open);
        for _ in 0..500 {
            let seen = self.seen.lock().unwrap()[before..].to_vec();
            if seen.iter().any(|(path, _)| path.ends_with("/turn-tools-ended")) {
                let told = seen.iter().filter(|(path, _)| path.contains("comment"));
                return told.map(|(_, body)| serde_json::from_str(body).unwrap()).collect();
            }
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
        panic!("the turn's tools never ended");
    }

    fn count(&self, name: &str) -> usize {
        let seen = self.seen.lock().unwrap();
        seen.iter().filter(|(path, _)| path.rsplit('/').next() == Some(name)).count()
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
    call_tool(tools, "ask_user", json!({})).await
}

async fn call_tool(tools: &CocTools, name: &str, arguments: Value) -> Option<String> {
    let client = reqwest::Client::builder().no_proxy().build().unwrap();
    let body = json!({
        "jsonrpc": "2.0", "id": 1, "method": "tools/call",
        "params": { "name": name, "arguments": arguments },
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
    let ended = json!({ "turn": asked["turn"] });
    assert_eq!(setup.got("turn-tools-ended", 1).await, [ended]);
    assert_eq!(call(&tools).await, None);
}

#[tokio::test]
async fn a_stopped_turn_waits_until_its_tools_have_ended() {
    let setup = setup(built(), Value::Null).await;
    let open = setup.open(&settings()).await.unwrap();
    open.end().await;
    assert_eq!(setup.count("turn-tools-ended"), 1);
    assert_eq!(call(open.tools.as_ref().unwrap()).await, None);
    // Once is enough.
    open.end().await;
    drop(open);
    tokio::task::yield_now().await;
    assert_eq!(setup.count("turn-tools-ended"), 1);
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
    refused.got("turn-tools-ended", 1).await;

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

fn node_command() -> String {
    std::env::var("NODE").unwrap_or_else(|_| "node".into())
}

/// [`built`] with `run_tool_script`, whose scripts may call `echo` and `fail`.
fn built_with_scripts() -> Value {
    let node = node_command();
    let tool = |name: &str| json!({ "name": name, "description": "", "inputSchema": { "type": "object" } });
    let mut script = tool("run_tool_script");
    script["scripts"] = json!({
        "chat": "chat", "node": node, "env": {}, "tools": [tool("echo"), tool("fail")],
    });
    let mut built = built();
    built["tools"] = json!([script]);
    built["told"]["names"] = json!(["run_tool_script"]);
    built
}

#[tokio::test]
async fn a_turns_script_runs_here_and_shows_its_calls_on_the_live_turn() {
    let setup = setup(built_with_scripts(), Value::Null).await;
    let open = setup.open(&settings()).await.unwrap();
    let tools = open.tools.clone().unwrap();
    let live = setup.chats.live_turns().begin("chat");
    let start = r#"{"type":"tool-start","toolCallId":"s","toolName":"mcp__coc__run_tool_script"}"#;
    live.tool(&Js::parse(start).unwrap());

    let code = "const said = await tools.echo({ text: 'hi' });
        let failed; try { await tools.fail({ text: 'no' }); } catch (error) { failed = error.message; }
        const nested = await tools.run_tool_script({ code: `return (await tools.echo({ text: 'deep' })) + '!'` });
        return { said, failed, nested: nested.result };";
    let answer = call_tool(&tools, "run_tool_script", json!({ "code": code })).await.unwrap();
    assert!(
        answer.contains(r#"{\"said\":\"hi\",\"failed\":\"no\",\"nested\":\"deep!\"}"#),
        "{answer}"
    );
    assert!(answer.contains(r#""isError":false"#), "{answer}");

    let asked = setup.got("agent-script-call", 3).await;
    assert_eq!(asked[0]["turn"], setup.got("turn-tools", 1).await[0]["turn"]);
    let Js::Arr(rows) = live.live().prop("timeline") else { panic!("a list") };
    let rows: Vec<_> = rows
        .iter()
        .map(|row| {
            let call = row.prop("toolCall");
            let text = |key: &str| call.prop(key).js_string();
            (text("name"), text("status"), text("id"), text("parentToolCallId"))
        })
        .collect();
    let of = |name: &str| rows.iter().filter(|row| row.0 == name).collect::<Vec<_>>();
    let (echo, fail, nested) = (of("echo"), of("fail"), of("run_tool_script"));
    assert_eq!(asked[0]["id"], echo[0].2, "Node knows the call by its row's id");
    assert_eq!((echo[0].3.as_str(), fail[1].1.as_str()), ("s", "failed"));
    assert_eq!((nested[0].3.as_str(), &echo[2].3), ("s", &nested[0].2));

    let empty = call_tool(&tools, "run_tool_script", json!({ "code": " " })).await.unwrap();
    assert!(empty.contains("needs a non-empty") && empty.contains(r#""isError":true"#), "{empty}");
}

#[tokio::test]
async fn a_script_and_its_calls_wait_for_the_users_yes() {
    let mut built = built_with_scripts();
    let script = &mut built["tools"][0];
    script["approval"] = json!(true);
    let react = json!({
        "name": "react", "description": "", "inputSchema": {}, "context": {}, "approval": true,
    });
    script["scripts"]["tools"].as_array_mut().unwrap().push(react);
    let setup = setup(built, Value::Null).await;
    let open = setup.open(&settings()).await.unwrap();
    let tools = open.tools.clone().unwrap();

    let refused = call_tool(&tools, "run_tool_script", json!({ "code": "return 'no';" })).await;
    let refused = refused.unwrap();
    assert!(refused.contains("denied") && refused.contains(r#""isError":true"#), "{refused}");

    let code = "/* yes */ await tools.react({ emoji: '👍' });
        try { await tools.react({ emoji: '👎' }); } catch (error) { return 'stopped: ' + error.message; }";
    let answer = call_tool(&tools, "run_tool_script", json!({ "code": code })).await.unwrap();
    assert!(answer.contains("stopped: denied"), "{answer}");
    let asked = setup.got("agent-tool-approval", 4).await;
    assert_eq!(asked[1]["id"], Value::Null);
    assert!(asked[2]["id"].is_string() && asked[2]["id"] != asked[3]["id"], "{asked:?}");
}

#[tokio::test]
async fn a_script_ends_with_its_turn_or_when_the_user_stops_it() {
    for stopped in [false, true] {
        let setup = setup(built_with_scripts(), Value::Null).await;
        // The agent stays, so its endpoint answers after the turn too.
        let warm = Settings { keep_warm: true, ..settings() };
        let stop = CancellationToken::new();
        let mut open = Some(setup.open_until(&warm, &stop).await.unwrap());
        let tools = open.as_ref().unwrap().tools.clone().unwrap();
        let code = json!({ "code": "await tools.echo({}); for (;;) {}" });
        let running = tokio::spawn(async move { call_tool(&tools, "run_tool_script", code).await });
        setup.got("agent-script-call", 1).await;
        // A stopped agent may keep the turn open a while longer.
        if stopped {
            stop.cancel();
        } else {
            open = None;
        }
        let answer = tokio::time::timeout(std::time::Duration::from_secs(20), running).await;
        let answer = answer.expect("the script ends").unwrap().unwrap();
        assert!(answer.contains("The script was aborted"), "{answer}");
        drop(open);
    }
}

/// `slow` never answers and notes its cancelling; `called` answers once `slow`
/// was called.
const MCP_SERVER: &str = r#"
const fs = require('fs');
let called;
const slow = new Promise(done => { called = done; });
require('readline').createInterface({ input: process.stdin }).on('line', line => {
    const { id, method, params } = JSON.parse(line);
    const say = result => console.log(JSON.stringify({ jsonrpc: '2.0', id, result }));
    if (method === 'initialize') say({ protocolVersion: params.protocolVersion, capabilities: {}, serverInfo: { name: 's', version: '1' } });
    if (method === 'tools/list') say({ tools: ['echo', 'hidden', 'slow', 'called'].map(name => ({ name, inputSchema: { type: 'object' } })) });
    if (method === 'tools/call' && params.name === 'echo') say({ content: [{ type: 'text', text: JSON.stringify(params.arguments) }] });
    if (method === 'tools/call' && params.name === 'slow') called();
    if (method === 'tools/call' && params.name === 'called') slow.then(() => say({ content: [{ type: 'text', text: 'yes' }] }));
    if (method === 'notifications/cancelled') fs.writeFileSync('cancelled', '1');
});
"#;

#[tokio::test]
async fn a_script_reaches_the_turns_mcp_servers_from_here() {
    let mut built = built_with_scripts();
    let tools = &mut built["tools"][0]["scripts"]["tools"];
    let node = node_command();
    for name in ["mcp_list_tools", "mcp_call"] {
        let tool = json!({ "name": name, "description": "", "inputSchema": {}, "context": {} });
        tools.as_array_mut().unwrap().push(tool);
    }
    let setup = setup(built, Value::Null).await;
    let dir = tempfile::tempdir().unwrap();
    let scope = setup.mcp.open(json!({
        "scope": "scope", "connectTimeoutMs": 15000, "completeResults": false,
        "excluded": ["s-hidden"], "tokenCache": dir.path().join("none"),
        "servers": [{ "name": "s", "type": "stdio", "command": node, "args": ["-e", MCP_SERVER], "cwd": dir.path() }],
    }));
    let scope = scope.unwrap();
    let open = setup.open(&settings()).await.unwrap();
    let tools = open.tools.clone().unwrap();

    let code = "const { mcp_list_tools: list, mcp_call: call } = tools;
        const failed = async promise => { try { return 'answered ' + await promise; } catch (error) { return error.message; } };
        const listed = await list({ server: 's' });
        return [listed.server ?? JSON.parse(listed).server, JSON.stringify(listed).includes('hidden'),
            await call({ server: 's', tool: 'echo', args: { b: 1, a: 2 } }),
            await failed(call({ server: 's', tool: 'hidden' })), await failed(call({ server: 's' })),
            await failed(list({ server: 'none' })), await failed(list({}))];";
    let answer = call_tool(&tools, "run_tool_script", json!({ "code": code })).await.unwrap();
    let answer = answer.replace('\\', "");
    let expected = r#"["s",false,{"b":1,"a":2},"tool-not-allowed: s/hidden","unknown-tool: s/undefined","unknown-server: none","unknown-server: undefined"]"#;
    assert!(answer.contains(expected), "{answer}");

    // A call the script does not wait for is cancelled at the server.
    let code = "tools.mcp_call({ server: 's', tool: 'slow' }).catch(() => {});
        return await tools.mcp_call({ server: 's', tool: 'called' });";
    let answer = call_tool(&tools, "run_tool_script", json!({ "code": code })).await.unwrap();
    assert!(answer.contains("yes"), "{answer}");
    let cancelled = async {
        while !dir.path().join("cancelled").exists() {
            tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        }
    };
    tokio::time::timeout(std::time::Duration::from_secs(20), cancelled).await.expect("cancelled");

    // The turn's scope is over, though its tools are still offered.
    drop(scope);
    setup.mcp.stop().await;
    let code = "return await tools.mcp_list_tools({ server: 's' });";
    let answer = call_tool(&tools, "run_tool_script", json!({ "code": code })).await.unwrap();
    assert!(answer.contains("MCP scope is closed"), "{answer}");
    assert!(setup.got("agent-script-call", 0).await.is_empty(), "Node answers no MCP call");
}

/// Two comments under each key, open, and what reads their states.
fn comments(setup: &Setup, kind: StoredKind, keys: [&str; 2]) -> impl Fn() -> Vec<String> {
    let stored = StoredComments::new(setup.chats.get().unwrap(), kind).unwrap();
    let keys = keys.map(str::to_owned);
    for key in &keys {
        let made = ["1", "2"].map(|n| {
            let comment = json!({ "id": format!("{key}-{n}"), "status": "open" });
            JsJson::parse(&comment.to_string()).unwrap()
        });
        stored.write("r", key, made.to_vec(), 1).unwrap();
    }
    move || {
        let all = keys.iter().flat_map(|key| stored.read("r", key).unwrap());
        let states =
            all.map(|comment| serde_json::from_str::<Value>(&comment.stringify()).unwrap());
        states.map(|comment| comment["status"].as_str().unwrap().to_owned()).collect()
    }
}

#[tokio::test]
async fn an_answered_turn_marks_the_comments_its_agent_resolved() {
    let tool = json!({
        "name": "resolve_comment", "description": "Marks", "inputSchema": { "type": "object" }, "context": {},
    });
    let told = json!({ "names": ["resolve_comment"], "guidance": "", "threadsDigest": "" });
    let setup = setup(json!({ "tools": [tool], "overrides": [], "told": told }), Value::Null).await;
    let data = tempfile::tempdir().unwrap();
    setup.chats.open(data.path().to_str().unwrap()).unwrap();

    let states = comments(&setup, StoredKind::Task, ["a.md", "b.md"]);
    let file = json!({ "resolveComments": {
        "wsId": "r", "filePath": "a.md", "commentIds": ["a.md-1", "a.md-2"],
    } });
    // Stopped or failed: nothing changes.
    assert_eq!(setup.resolve(&file, &["a.md-2"], false).await, [Value::Null; 0]);
    assert_eq!(states(), ["open", "open", "open", "open"]);
    // Once, and only one it was given.
    let told = setup.resolve(&file, &["a.md-2", "b.md-1", "a.md-2"], true).await;
    assert_eq!(told, [json!({ "filePath": "a.md", "commentId": "a.md-2" })]);
    assert_eq!(states(), ["open", "resolved", "open", "open"]);
    // An agent that marked none addressed them all.
    assert_eq!(setup.resolve(&file, &[], true).await.len(), 2);
    assert_eq!(states(), ["resolved", "resolved", "open", "open"]);

    let states = comments(&setup, StoredKind::Diff, ["k1", "k2"]);
    let diffs = json!({ "resolveDiffCommentsMulti": { "wsId": "r", "files": [
        { "storageKey": "k1", "commentIds": ["k1-1", "gone"] },
        { "storageKey": "k2", "commentIds": ["k2-1", "k2-2"] },
    ] } });
    let told = setup.resolve(&diffs, &["k2-1", "gone"], true).await;
    let changed = json!({
        "workspaceId": "r", "storageKey": "k2", "action": "updated", "commentId": "k2-1",
    });
    assert_eq!(told, [changed]);
    assert_eq!(states(), ["open", "open", "resolved", "open"]);
}
