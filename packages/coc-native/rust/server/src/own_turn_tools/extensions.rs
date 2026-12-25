//! Canvas extensions and the tools of a chat: what the extensions bring to a
//! turn (coc's `llm-tools/extension-session-tools.ts`), and the tools of the
//! chat that an extension may call without a turn, which nobody watches (coc's
//! `executors/owner-script-runner.ts`).

use std::path::Path;
use std::sync::Arc;

use coc_native_core::canvas_extensions::host::script_tools::is_extension_script_tool;
use coc_native_core::canvas_extensions::Owner;
use coc_native_core::executors::tool_approval::UNATTENDED_DENIED_MESSAGE;
use coc_native_core::mcp_client::{McpScope, ScopeOptions, CONNECT_TIMEOUT};
use coc_native_core::ralph::json::Js;
use coc_native_core::storage_snapshot::layout::repo_data_path;
use serde_json::{json, Value};
use uuid::Uuid;

use super::{to_value, OwnTurnTools, Turn, CANVAS_TOOLS};
use crate::agent_tools::{AgentTools, Tool};
use crate::mcp_client::servers_of;
use crate::services::extension_service::tool_policy;
use crate::services::turn_place;
use crate::services::Answer;

const TOOL_SCRIPT: &str = "run_tool_script";

impl OwnTurnTools {
    /// Adds what the chat's extensions bring to the `answer` to `turn-tools`, in
    /// a turn that has the tools for them. An extension's tool never takes the
    /// place of another.
    pub(super) async fn add_extensions(
        &self,
        turn: &Turn,
        answer: &mut Value,
    ) -> Result<(), String> {
        let told = answer["told"]["names"].as_array().into_iter().flatten();
        let mut names: Vec<String> =
            told.filter_map(|name| name.as_str().map(str::to_owned)).collect();
        let canvases = names.iter().any(|name| CANVAS_TOOLS.contains(&name.as_str()));
        let (Some(extensions), Some(workspace), true) =
            (&self.stores.canvas_extensions, &turn.workspace, canvases)
        else {
            return Ok(());
        };
        let found = extensions.told(workspace).await?.into_iter();
        answer["told"]["canvasExtensions"] = found
            .map(|(key, description)| json!({ "extensionKey": key, "description": description }))
            .collect();
        if turn.place.orchestrator {
            return Ok(());
        }
        let owner = Owner { workspace_id: workspace.clone(), process_id: turn.chat.clone() };
        let brought = extensions.brought(&owner).await.unwrap_or_else(|error| {
            eprintln!("[coc-server] the tools of canvas extensions are not in this turn: {error}");
            Vec::new()
        });
        let mut tools = Vec::new();
        for (key, extension, tool) in brought.into_iter().flat_map(|(key, name, tools)| {
            tools.into_iter().map(move |tool| (key.clone(), name.clone(), tool))
        }) {
            let name = tool.prop("name").js_string();
            if names.contains(&name) {
                eprintln!("[coc-server] the tool {name} of canvas extension {key} is left out: there is one of that name");
                continue;
            }
            let described = tool.prop("description");
            let schema = tool.prop("parameters");
            tools.push(json!({
                "name": name,
                "description": match described.is_nullish() {
                    true => format!("Tool from the {extension} Copilot extension."),
                    false => described.js_string(),
                },
                "inputSchema": match schema.is_nullish() {
                    true => json!({ "type": "object", "properties": {} }),
                    false => to_value(&schema),
                },
                "context": {
                    "workspaceId": owner.workspace_id,
                    "processId": owner.process_id,
                    "canvasExtension": key,
                },
                "approval": false,
            }));
            names.push(name);
        }
        if let Value::Array(all) = &mut answer["tools"] {
            all.extend(tools);
        }
        answer["told"]["names"] = json!(names);
        Ok(())
    }

    /// The tools of the chat `owner` that its extensions may call. `folder` is
    /// the chat's, `home` the user's.
    pub(crate) async fn unattended(
        self: &Arc<Self>,
        owner: &Owner,
        folder: String,
        home: &Path,
    ) -> Result<Unattended, String> {
        let agent = self.stores.agent_tools.clone().ok_or("the agents' tools are not here")?;
        let chats = self.stores.chats.as_ref().ok_or("the chat database is not open")?;
        let request = json!({
            "chatId": owner.process_id,
            "first": false,
            "mode": "ask",
            "payload": {},
            "workingDirectory": folder,
        });
        let (turn, _, answer) = self.build(&request).await?;
        let turn = Turn { attended: false, ..turn };
        let mut tools: Vec<Tool> =
            serde_json::from_value(answer["tools"].clone()).map_err(super::plain)?;
        tools.retain(|tool| is_extension_script_tool(&tool.name));

        let repo = &owner.workspace_id;
        let policy = tool_policy(&repo_data_path(&self.data_dir, repo, "preferences.json"));
        let mut off = policy.disabled;
        off.extend(turn.place.excluded().iter().map(|tool| (*tool).to_owned()));
        let asked = turn_place::Asked {
            repo_id: repo.clone(),
            folder,
            home: home.to_string_lossy().into_owned(),
            clone_failures: Js::Undef,
            model_slot: "followUp",
        };
        let place = turn_place::find(chats, asked).await.map_err(|answer| match answer {
            Answer::Error(error) => error.message,
            _ => "the chat database is not open".to_owned(),
        })?;
        // The servers go with the scripts.
        let mcp = (!off.iter().any(|tool| tool == TOOL_SCRIPT)).then(|| {
            McpScope::new(ScopeOptions {
                servers: servers_of(&place.mcp_servers),
                excluded: off.clone(),
                connect_timeout: CONNECT_TIMEOUT,
                token_cache: home.join(".copilot").join("mcp-oauth-config"),
                complete_results: true,
            })
        });
        let name = Uuid::new_v4().to_string();
        self.turns().insert(name.clone(), turn);
        Ok(Unattended {
            own: Arc::clone(self),
            agent,
            turn: name,
            tools,
            mcp,
            off,
            asking: policy.approval_required,
        })
    }
}

/// What an extension may use of its chat's tools for one call. Dropping it takes
/// the tools away.
pub(crate) struct Unattended {
    own: Arc<OwnTurnTools>,
    pub agent: AgentTools,
    /// The name the tools know the call by.
    pub turn: String,
    pub tools: Vec<Tool>,
    mcp: Option<McpScope>,
    /// The tools that are off, and those the user has to approve.
    off: Vec<String>,
    asking: Vec<String>,
}

impl Drop for Unattended {
    fn drop(&mut self) {
        self.own.turns().remove(&self.turn);
    }
}

/// Nobody is there to approve a call.
fn denied() -> Js {
    Js::obj(vec![
        ("textResultForLlm", Js::str(UNATTENDED_DENIED_MESSAGE)),
        ("resultType", Js::str("denied")),
        ("error", Js::str(UNATTENDED_DENIED_MESSAGE)),
    ])
}

impl Unattended {
    /// Runs one of [`Self::tools`]; its result comes whole.
    pub async fn call(&self, name: &str, args: &Js) -> Result<Js, String> {
        let tool = self.tools.iter().find(|tool| tool.name == name);
        let tool = tool.ok_or_else(|| format!("Unknown tool: {name}"))?;
        if tool.approval {
            return Ok(denied());
        }
        self.agent.run_tool(&self.turn, tool, args).await.map_err(|error| error.message)
    }

    /// The MCP servers, for the call `tool` that a script has for them.
    pub fn mcp(&self, tool: &str) -> Result<&McpScope, String> {
        let mcp = self.mcp.as_ref().filter(|_| !self.off.iter().any(|off| off == tool));
        mcp.ok_or_else(|| format!("Unknown tool: {tool}"))
    }

    /// The refusal of `tool`, when the user has to approve it.
    pub fn refusal(&self, tool: &str) -> Option<Js> {
        self.asking.iter().any(|asking| asking == tool).then(denied)
    }

    /// Ends the MCP servers that were started.
    pub async fn close(&self) {
        if let Some(mcp) = &self.mcp {
            mcp.close().await;
        }
    }
}
