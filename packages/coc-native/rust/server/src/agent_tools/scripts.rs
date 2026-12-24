//! `run_tool_script` of a turn that runs here: the script's process is started
//! here, its calls are answered as the turn's own ([`AgentTools::call`]) and
//! shown on the chat's live turn. The turn's MCP servers are asked from here
//! when `mcp_client.rs` holds their connections. The calls Node answers go to it
//! one stream each, so that Node drops the ones whose script ended first.

use std::sync::Arc;

use coc_base::CancellationToken;
use coc_native_core::ralph::json::Js;
use coc_native_core::tool_script::{self, ToolAnswer, ToolCall, ToolHost};
use coc_native_core::transcripts::json::Json;
use serde::Deserialize;
use serde_json::{json, Value};
use uuid::Uuid;

use super::{text_result, AgentTools, ServerHost, Tool};
use crate::mcp_client::CLOSED;
use crate::rpc;
use crate::turn_writes::TurnWrites;

/// What a script of the turn needs, on its `run_tool_script`.
#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Scripts {
    /// The chat whose live turn shows the calls.
    chat: String,
    /// The Node executable, and what it needs on top of this process's
    /// environment.
    node: String,
    env: std::collections::HashMap<String, String>,
    /// The tools a script may call.
    tools: Vec<Tool>,
}

impl AgentTools {
    /// Run one script; `stop` ends it with its turn.
    pub(super) async fn run_script(
        &self,
        turn: &str,
        scripts: Scripts,
        arguments: &Value,
        stop: &CancellationToken,
    ) -> Value {
        let code = arguments["code"].as_str().filter(|code| !code.trim().is_empty());
        let Some(code) = code else {
            return text_result("run_tool_script needs a non-empty `code` string.", true);
        };
        let script = tool_script::Script {
            code: code.to_owned(),
            node: tool_script::Node {
                command: scripts.node.clone(),
                env: scripts.env.clone().into_iter().collect(),
            },
            tools: scripts.tools.iter().map(|tool| tool.name.clone()).collect(),
            // The live turn finds the script's row: the agent does not say which it is.
            call_id: Uuid::new_v4().to_string(),
            depth: 1,
            state: None,
            require_json_result: false,
            allow_nested: true,
        };
        let host = Calls { tools: self.clone(), turn: turn.to_owned(), scripts };
        let outcome = tool_script::run(script, Arc::new(host), stop).await;
        text_result(outcome.payload().stringify(), outcome.result.is_err())
    }

    /// One call of a script that Node answers.
    async fn script_call(&self, turn: &str, id: &str, name: &str, arguments: &Value) -> Value {
        let call = json!({ "turn": turn, "id": id, "name": name, "arguments": arguments });
        let failed =
            |error: String| text_result(format!("the CoC server did not answer: {error}"), true);
        let node = match self.node() {
            Ok(node) => node,
            Err(error) => return text_result(error.message, true),
        };
        match rpc::stream_and_wait(node, "agent-script-call", &call).await {
            Ok(mut answer) => answer.next().await.unwrap_or_else(|error| failed(error.to_string())),
            Err(error) => failed(error.to_string()),
        }
    }
}

const MCP_LIST_TOOLS: &str = "mcp_list_tools";
const MCP_CALL: &str = "mcp_call";

/// A name the script gave. One that is not text names nothing.
fn named(args: &Json, key: &str, unknown: &str) -> Result<String, String> {
    match args.get(key) {
        Some(Json::Str(name)) => Ok(name.clone()),
        other => {
            let other = other.map_or_else(|| "undefined".to_owned(), Json::stringify);
            Err(format!("{unknown}{other}"))
        }
    }
}

impl AgentTools {
    /// `mcp_list_tools` or `mcp_call`, over the scope Node opened for the turn.
    async fn mcp(&self, turn: &str, tool: &str, args: &Json) -> Result<String, String> {
        let host = ServerHost { tools: self, node_turn: Some((turn, tool)) };
        let scope = host.node("mcp.scope", Vec::new()).await.map_err(|error| error.message)?;
        let scope = self.0.mcp.get(&scope.js_string()).ok_or(CLOSED)?;
        let server = named(args, "server", "unknown-server: ")?;
        let cancel = CancellationToken::new();
        // The script may end first: its request is then cancelled at the server.
        let _ended = cancel.clone().drop_guard();
        let (tool, args) = (tool.to_owned(), args.clone());
        let asked = tokio::spawn(async move {
            if tool == MCP_LIST_TOOLS {
                let tools = scope.list_tools(&server, &cancel).await?;
                let tools = Json::Arr(tools.iter().map(|tool| tool.to_json()).collect());
                let listed =
                    vec![("server".to_owned(), Json::Str(server)), ("tools".to_owned(), tools)];
                return Ok(Json::Obj(listed).stringify());
            }
            let tool = named(&args, "tool", &format!("unknown-tool: {server}/"))?;
            let args = args.get("args").filter(|args| !matches!(args, Json::Null)).cloned();
            scope.call_tool(&server, &tool, args, &cancel).await
        });
        asked.await.map_err(|error| error.to_string())?
    }
}

/// The calls of one script.
struct Calls {
    tools: AgentTools,
    turn: String,
    scripts: Scripts,
}

/// An MCP `CallToolResult` as a script gets it.
fn answer(name: &str, result: &Value) -> Result<ToolAnswer, String> {
    let text = result["content"][0]["text"].as_str().unwrap_or_default().to_owned();
    if result["isError"] == true {
        return Err(if text.is_empty() { format!("{name} failed") } else { text });
    }
    let parts = result["content"].as_array().into_iter().flatten();
    let images = parts.filter(|part| part["type"] == "image").count();
    Ok(ToolAnswer { text, images: images.try_into().unwrap_or(u32::MAX) })
}

impl ToolHost for Calls {
    fn call(&self, id: &str, name: &str, args: &Json) -> ToolCall {
        let (tools, turn, id) = (self.tools.clone(), self.turn.clone(), id.to_owned());
        let name = name.to_owned();
        let tool = self.scripts.tools.iter().find(|tool| tool.name == name).cloned();
        let args = args.clone();
        Box::pin(async move {
            let tool = tool.ok_or_else(|| format!("Unknown tool: {name}"))?;
            let arguments = serde_json::from_str(&args.stringify()).unwrap_or(Value::Null);
            if tool.context.is_some() && [MCP_LIST_TOOLS, MCP_CALL].contains(&name.as_str()) {
                if let Err(refusal) = tools.approve(&turn, &tool, Some(&id), &arguments).await {
                    return answer(&name, &refusal);
                }
                let text = tools.mcp(&turn, &name, &args).await;
                return text.map(|text| ToolAnswer { text, images: 0 });
            }
            let result = match tool.context {
                Some(_) => tools.call(&turn, &tool, Some(&id), &arguments).await,
                None => tools.script_call(&turn, &id, &name, &arguments).await,
            };
            answer(&name, &result)
        })
    }

    fn event(&self, event: Json) {
        let chats = &self.tools.0.chats;
        let live = chats.live_turns().get(&self.scripts.chat).filter(|live| !live.finalized());
        let (Some(live), Some(event)) = (live, Js::parse(&event.stringify())) else { return };
        if live.nested(&event) {
            if let Ok(database) = TurnWrites::database(chats) {
                // The next write, or the final turn, stores what this one could not.
                tokio::spawn(async move { live.flush(database, true).await });
            }
        }
    }
}
