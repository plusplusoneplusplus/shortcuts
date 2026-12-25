//! `run_tool_script` of a turn (coc's `llm-tools/run-tool-script-tool.ts`): what
//! its scripts may call, which are the turn's own tools and its MCP servers.

use coc_native_core::executors::tool_approval::gated_tools;
use coc_native_core::llm_tool_registry::is_scriptable;
use coc_native_core::llm_tools::definitions::definition;
use coc_native_core::mcp_client::{McpScope, ScopeOptions, Server, CONNECT_TIMEOUT};
use coc_native_core::ralph::json::Js;
use coc_native_core::tool_script::{MAX_CALLS, MAX_DEPTH, MAX_IN_FLIGHT, TOOL_NAME};
use serde_json::{json, Value};

use super::{policy, to_value, OwnTurnTools, Turn};
use crate::mcp_client::servers_of;
use crate::own_canvases::home;
use crate::services::turn_place;
use crate::services::Answer;

const MCP_TOOLS: [&str; 2] = ["mcp_list_tools", "mcp_call"];

impl OwnTurnTools {
    /// Says on the `run_tool_script` of `answer`, if the turn has one, what a
    /// script may call: the tools before it. The MCP servers are held under the
    /// turn's `name` until it ends, and start when a script asks for them.
    pub(super) async fn add_scripts(
        &self,
        name: &str,
        folder: &str,
        turn: &mut Turn,
        answer: &mut Value,
    ) -> Result<(), String> {
        let Some(tools) = answer["tools"].as_array_mut() else { return Ok(()) };
        let Some(at) = tools.iter().position(|tool| tool["name"] == TOOL_NAME) else {
            return Ok(());
        };
        let known = |tool: &&Value| tool["name"].as_str().is_some_and(is_scriptable);
        let mut callable: Vec<Value> = tools[..at].iter().filter(known).cloned().collect();

        let repo = turn.workspace.clone().unwrap_or_default();
        let clients = self.stores.mcp_client.as_ref();
        let servers = match clients {
            Some(_) => self.mcp_servers(&repo, folder).await?,
            None => Vec::new(),
        };
        let names: Vec<Js> = servers.iter().map(|server| Js::str(&server.name)).collect();
        if let (Some(clients), false) = (clients, servers.is_empty()) {
            let (off, asking) = policy(&self.data_dir, turn.workspace.as_deref());
            let on = MCP_TOOLS.into_iter().filter(|tool| !off.iter().any(|off| off == tool));
            let on: Vec<String> = on.map(str::to_owned).collect();
            let gated = gated_tools(&asking, &on);
            for tool in on {
                let known = definition(&tool, &Js::Undef).ok_or("a tool has no definition")?;
                callable.push(json!({
                    "name": tool,
                    "description": known.prop("description").js_string(),
                    "inputSchema": to_value(&known.prop("parameters")),
                    "context": {},
                    "approval": gated.contains(&tool),
                }));
                if gated.contains(&tool) {
                    turn.gated.push(tool);
                }
            }
            clients.hold(
                name,
                McpScope::new(ScopeOptions {
                    servers,
                    excluded: off,
                    connect_timeout: CONNECT_TIMEOUT,
                    token_cache: home().join(".copilot").join("mcp-oauth-config"),
                    complete_results: false,
                }),
            );
        }
        // Until the server says what runs scripts, none can.
        let node = self.node.get().cloned().unwrap_or(Some(String::new()));
        let limits = json!({ "calls": MAX_CALLS, "inFlight": MAX_IN_FLIGHT, "depth": MAX_DEPTH });
        let may = callable.iter().map(|tool| Js::from_value(&tool["name"])).collect();
        let options = Js::obj(vec![
            ("toolNames", Js::Arr(may)),
            ("mcpServers", Js::Arr(names)),
            ("limits", Js::from_value(&limits)),
            ("withoutIntl", Js::Bool(node.is_none())),
        ]);
        let known = definition(TOOL_NAME, &options).ok_or("a tool has no definition")?;
        let script = &mut tools[at];
        script["description"] = json!(known.prop("description").js_string());
        script["scripts"] = json!({
            "chat": turn.chat,
            "node": node,
            // The desktop app's own program is Node.js then.
            "env": { "ELECTRON_RUN_AS_NODE": "1" },
            "tools": callable,
        });
        Ok(())
    }

    /// The MCP servers of a chat in `repo` that are on.
    pub(super) async fn mcp_servers(
        &self,
        repo: &str,
        folder: &str,
    ) -> Result<Vec<Server>, String> {
        let chats = self.stores.chats.as_ref().ok_or("the chat database is not open")?;
        let asked = turn_place::Asked {
            repo_id: repo.to_owned(),
            folder: folder.to_owned(),
            home: home().to_string_lossy().into_owned(),
            clone_failures: Js::Undef,
            model_slot: "followUp",
        };
        let place = turn_place::find(chats, asked).await.map_err(|answer| match answer {
            Answer::Error(error) => error.message,
            _ => "the chat database is not open".to_owned(),
        })?;
        Ok(servers_of(&place.mcp_servers))
    }
}
