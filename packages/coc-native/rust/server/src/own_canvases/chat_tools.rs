//! What an extension may do with the tools of its chat, without a turn: list
//! them, call one, and run a script that calls them (coc's
//! `canvas-extensions/tools.ts` and `canvas/owner-tool-script-service.ts`). The
//! tools are those that only read, and those of the chat's MCP servers.
//!
//! Remote MCP servers are reached as from a tool script: with the headers of
//! their settings, or the access token the Copilot CLI keeps.

use std::future::Future;
use std::sync::Arc;
use std::time::Duration;

use coc_native_core::canvas_extensions::host::script_tools::{self, is_extension_script_tool};
use coc_native_core::canvas_extensions::mcp::McpServerStatus;
use coc_native_core::canvas_extensions::Owner;
use coc_native_core::ralph::json::Js;
use coc_native_core::tool_script::{self, Engine, Node, Script, ToolCall, ToolHost};
use coc_native_core::transcripts::json::Json;
use futures_util::future::join_all;
use tokio_util::sync::CancellationToken;

use super::{home, OwnCanvases};
use crate::agent_tools::scripts::answer;
use crate::agent_tools::tool_result;
use crate::own_turn_tools::extensions::Unattended;

/// How long a script may run, and a list or a call of CoC's own tools take.
const LIMIT: Duration = Duration::from_secs(30);
const MCP_CALL_LIMIT: Duration = Duration::from_secs(300);
const MAX_SERVERS: usize = 50;
/// Servers asked for their tools at a time.
const AT_ONCE: usize = 4;
const MAX_RESULT_BYTES: usize = 16 * 1024 * 1024;
const RESULT_KINDS: [&str; 5] = ["success", "failure", "timeout", "rejected", "denied"];
const INVALID_RESULT: &str = "Invalid extension tool execution result";

/// The code and message of what went wrong.
type Failed = (&'static str, String);

fn script_error(error: String) -> Failed {
    ("script-error", error)
}

fn shown((code, message): Failed) -> String {
    format!("{code}: {message}")
}

fn unavailable(name: &str) -> String {
    format!("Extension tool is unavailable: {name}")
}

/// `work` within its time, whose result is not too long to hand over.
async fn limited(
    limit: Duration,
    work: impl Future<Output = Result<Js, String>>,
) -> Result<Js, Failed> {
    let late = |_| ("timeout", "Tool script timed out".to_owned());
    let result = tokio::time::timeout(limit, work).await.map_err(late)?.map_err(script_error)?;
    fits(result)
}

fn fits(result: Js) -> Result<Js, Failed> {
    match result.stringify().map_or(0, |text| text.len()) > MAX_RESULT_BYTES {
        true => {
            Err(("result-limit", "Tool script result exceeds the serialized byte limit".into()))
        }
        false => Ok(result),
    }
}

/// Whether a tool's result is one as the Copilot SDK has them; the error for
/// one that looks like it and is not.
fn is_whole(result: &Js) -> Result<bool, String> {
    let kind = result.prop("resultType");
    let known = matches!(&kind, Js::Str(kind) if RESULT_KINDS.contains(&kind.as_str()));
    let whole = known
        && matches!(result.prop("textResultForLlm"), Js::Str(_))
        && matches!(result.prop("error"), Js::Undef | Js::Str(_));
    match whole || result.get("resultType").is_none() {
        true => Ok(whole),
        false => Err(INVALID_RESULT.into()),
    }
}

/// A JSON object from an MCP server, as text.
fn read(text: &str) -> Result<Js, String> {
    Js::parse(text).ok_or_else(|| INVALID_RESULT.into())
}

/// The tools the MCP server `server` lists for the chat.
async fn listed_by(
    tools: &Unattended,
    server: &str,
    signal: &CancellationToken,
) -> Result<Js, String> {
    let found = tools.mcp("mcp_list_tools")?.list_tools(server, signal).await?;
    let one = |tool: &coc_native_core::mcp_client::Tool| {
        let schema = tool.input_schema.as_ref().and_then(|schema| Js::parse(&schema.stringify()));
        Js::obj(vec![
            ("name", Js::Str(format!("{server}-{}", tool.name))),
            ("description", Js::str(tool.description.as_deref().unwrap_or_default())),
            ("mcpServerName", Js::str(server)),
            ("mcpToolName", Js::str(&tool.name)),
            ("input_schema", schema.unwrap_or(Js::Undef)),
        ])
    };
    Ok(Js::Arr(found.iter().map(one).collect()))
}

async fn call_mcp(
    tools: &Unattended,
    tool: &Js,
    args: &Js,
    signal: &CancellationToken,
) -> Result<Js, String> {
    let mcp = tools.mcp("mcp_call")?;
    if let Some(refusal) = tools.refusal("mcp_call") {
        return Ok(refusal);
    }
    let args = args.stringify().and_then(|args| Json::parse(&args));
    let (server, name) = (tool.prop("mcpServerName"), tool.prop("mcpToolName"));
    let result = mcp.call_tool(&server.js_string(), &name.js_string(), args, signal).await?;
    read(&result)
}

/// The calls of an extension's script.
struct Calls(Arc<Unattended>);

impl ToolHost for Calls {
    fn call(&self, _: &str, name: &str, args: &Json) -> ToolCall {
        let (tools, name, args) = (self.0.clone(), name.to_owned(), args.stringify());
        Box::pin(async move {
            let args = Js::parse(&args).unwrap_or(Js::Null);
            answer(&name, &tool_result(&tools.call(&name, &args).await?))
        })
    }

    /// The chat shows nothing of them.
    fn event(&self, _: Json) {}
}

/// What the extension gets for its script.
fn script_outcome(outcome: tool_script::Outcome) -> Js {
    let js = |value: &Json| Js::parse(&value.stringify()).unwrap_or(Js::Null);
    let logs = outcome.logs.iter().map(|entry| js(entry).prop("text")).collect();
    let more = match &outcome.result {
        Ok(result) => vec![("result", js(result))],
        Err(error) => {
            let message = js(error).prop("message");
            vec![("code", Js::str("script-error")), ("error", message)]
        }
    };
    Js::obj(vec![
        ("ok", Js::Bool(outcome.result.is_ok())),
        ("logs", Js::Arr(logs)),
        ("callCount", Js::Num(outcome.call_count.into())),
    ])
    .spread(more)
}

fn failed_script((code, error): Failed) -> Js {
    Js::obj(vec![
        ("ok", Js::Bool(false)),
        ("code", Js::str(code)),
        ("error", Js::Str(error)),
        ("logs", Js::Arr(Vec::new())),
        ("callCount", Js::Num(0.0)),
    ])
}

impl OwnCanvases {
    /// `listMcpServers`: the servers, with what listing their tools showed.
    pub(super) fn listed(&self, host: &str, servers: &[McpServerStatus]) -> Result<String, String> {
        self.check_running(host)?;
        let running = self.running();
        let seen = running.get(host).map(|found| &found.servers);
        let servers = servers.iter().map(|server| {
            let seen = seen.and_then(|seen| seen.get(&server.name)).copied();
            let status = seen.filter(|_| server.status != "disabled").unwrap_or(server.status);
            let mut line = vec![
                ("name", Js::str(&server.name)),
                ("status", Js::str(status)),
                ("source", Js::str(server.source)),
            ];
            if status == "failed" {
                let why = "Tool discovery failed; check MCP connection and authentication";
                line.push(("error", Js::str(why)));
            }
            Js::obj(line)
        });
        Ok(Js::obj(vec![("servers", Js::Arr(servers.collect()))]).to_json())
    }

    /// The names of the MCP servers that are on.
    async fn servers_on(&self, owner: &Owner) -> Result<Vec<String>, String> {
        let servers = self.mcp_servers(owner.workspace_id.clone()).await?.into_iter();
        let on = servers.filter(|server| server.status != "disabled");
        Ok(on.map(|server| server.name).collect())
    }

    /// Does `work` with the chat's tools. It is cancelled when nobody waits for
    /// it any more, and its MCP servers end with it.
    async fn with_tools<T, F>(
        &self,
        owner: &Owner,
        work: impl FnOnce(Arc<Unattended>, CancellationToken) -> F,
    ) -> Result<T, String>
    where
        T: Send + 'static,
        F: Future<Output = T> + Send + 'static,
    {
        let folder = self.chat(owner).await?.prop("workingDirectory");
        let folder = if folder.truthy() { folder.js_string() } else { String::new() };
        let tools = self.0.turn_tools.unattended(owner, folder, &home()).await?;
        let (tools, signal) = (Arc::new(tools), CancellationToken::new());
        let _dropped = signal.clone().drop_guard();
        let work = work(tools.clone(), signal.clone());
        let done = tokio::spawn(async move {
            let done = tokio::select! {
                done = work => Some(done),
                () = signal.cancelled() => None,
            };
            tools.close().await;
            done
        });
        let done = done.await.map_err(|error| error.to_string())?;
        done.ok_or_else(|| "aborted: Tool script cancelled".into())
    }

    /// `getToolMetadata`: the tools the extension may call.
    pub(super) async fn tools(&self, host: &str, owner: &Owner) -> Result<Js, String> {
        self.chat(owner).await?;
        let servers = self.servers_on(owner).await?;
        if servers.len() > MAX_SERVERS {
            return Err("Extension tool discovery exceeds the server limit".into());
        }
        let list = |tools: Arc<Unattended>, signal: CancellationToken| async move {
            let own = tools.tools.iter().map(|tool| {
                Js::obj(vec![
                    ("name", Js::str(&tool.name)),
                    ("description", Js::str(&tool.description)),
                    ("input_schema", Js::from_value(&tool.input_schema)),
                ])
            });
            let mut all: Vec<Js> = own.collect();
            let mut seen = Vec::new();
            for servers in servers.chunks(AT_ONCE) {
                let asked =
                    servers.iter().map(|server| limited(LIMIT, listed_by(&tools, server, &signal)));
                for (server, found) in servers.iter().zip(join_all(asked).await) {
                    let status = match found {
                        Ok(Js::Arr(found)) => {
                            all.extend(found);
                            "connected"
                        }
                        Ok(_) => "failed",
                        Err(("script-error", error)) => {
                            eprintln!("[coc-server] the MCP server {server} does not list its tools for a canvas extension: {error}");
                            "failed"
                        }
                        Err(failed) => return Err(shown(failed)),
                    };
                    seen.push((server.clone(), status));
                }
            }
            Ok((all, seen))
        };
        let (all, seen) = self.with_tools(owner, list).await??;
        self.chat(owner).await?;
        let mut names = std::collections::HashSet::new();
        if !all.iter().all(|tool| names.insert(tool.prop("name").js_string())) {
            return Err("Ambiguous extension tool names".into());
        }
        let tools = Js::obj(vec![("tools", Js::Arr(all))]);
        let mut running = self.running();
        let running = running.get_mut(host).ok_or(super::STOPPED)?;
        running.servers.extend(seen);
        running.tools = Some(tools.clone());
        Ok(tools)
    }

    /// `executeTool`: calls one of [`Self::tools`].
    pub(super) async fn execute(
        &self,
        host: &str,
        owner: &Owner,
        params: &Js,
    ) -> Result<Js, String> {
        self.chat(owner).await?;
        let known = self.running().get(host).and_then(|running| running.tools.clone());
        let known = match known {
            Some(known) => known,
            None => self.tools(host, owner).await?,
        };
        let (name, args) = (params.prop("name").js_string(), params.prop("arguments"));
        let Js::Arr(known) = known.prop("tools") else { return Err(unavailable(&name)) };
        let tool = known.into_iter().find(|tool| tool.prop("name") == Js::str(&name));
        let tool = tool.ok_or_else(|| unavailable(&name))?;
        let server = tool.prop("mcpServerName");
        let remote = server.truthy();
        if remote && !self.servers_on(owner).await?.contains(&server.js_string()) {
            return Err(unavailable(&name));
        }
        let call = |tools: Arc<Unattended>, signal: CancellationToken| async move {
            if remote {
                return limited(MCP_CALL_LIMIT, call_mcp(&tools, &tool, &args, &signal)).await;
            }
            if !is_extension_script_tool(&name) {
                return Err(script_error(unavailable(&name)));
            }
            limited(LIMIT, tools.call(&name, &args)).await
        };
        let result = self.with_tools(owner, call).await?.map_err(shown)?;
        self.chat(owner).await?;
        self.check_running(host)?;
        if is_whole(&result)? {
            return Ok(result);
        }
        if remote {
            return Err(INVALID_RESULT.into());
        }
        let text = match &result {
            Js::Str(text) => text.clone(),
            other => other.to_json(),
        };
        Ok(Js::obj(vec![
            ("resultType", Js::str("success")),
            ("textResultForLlm", Js::Str(text)),
            ("structuredContent", result),
        ]))
    }

    /// `runScript`: runs the extension's `code` with the `tools` it declared.
    pub(super) async fn run_script(
        &self,
        host: &str,
        owner: &Owner,
        params: &Js,
    ) -> Result<Js, String> {
        self.chat(owner).await?;
        let json = |key: &str| params.prop(key).stringify().and_then(|text| Json::parse(&text));
        let names = match script_tools::validate(json("tools").as_ref()) {
            Ok(names) => names,
            Err(error) => return Ok(failed_script(("tool-not-allowed", error))),
        };
        let (code, state) = (params.prop("code").js_string(), json("state"));
        let command = self.0.node.get().cloned().unwrap_or_default();
        let run = |tools: Arc<Unattended>, signal: CancellationToken| async move {
            let offered = names.into_iter();
            let script = Script {
                code,
                // Extensions need Node themselves.
                engine: Engine::Node(Node {
                    command,
                    // The desktop app's own program is Node.js then.
                    env: vec![("ELECTRON_RUN_AS_NODE".into(), "1".into())],
                }),
                tools: offered
                    .filter(|name| tools.tools.iter().any(|tool| tool.name == *name))
                    .collect(),
                call_id: String::new(),
                depth: 1,
                state,
                require_json_result: true,
                allow_nested: false,
            };
            let run = tool_script::run(script, Arc::new(Calls(tools)), &signal);
            let late = |_| ("timeout", "Tool script timed out".to_owned());
            let outcome = tokio::time::timeout(LIMIT, run).await.map_err(late)?;
            fits(script_outcome(outcome))
        };
        let outcome = self.with_tools(owner, run).await?.unwrap_or_else(failed_script);
        self.chat(owner).await?;
        self.check_running(host)?;
        Ok(outcome)
    }
}
