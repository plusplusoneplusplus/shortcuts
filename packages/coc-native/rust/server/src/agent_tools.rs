//! CoC's own agent tools (`coc_llm_tools`), served to the agents from here
//! (`COC_STORE_OWNER_AGENT_TOOLS=server`; needs the chat database).
//!
//! A chat turn registers its tools ([`AgentTools::register`]) and gets the
//! address and token of the loopback MCP endpoint its agent calls
//! ([`McpBridge`]). A turn prepared in this process calls these functions
//! itself; for the turns Node prepares, coc's
//! `agents/llm-tools/server-bridge.ts` does it over the internal channel.
//!
//! Who answers a tool is settled when it is registered ([`Tool::context`]) and
//! never changes: a call that fails here has failed. A tool answered here runs
//! `coc_native_core::llm_tools`, and this file is its [`Host`]: what the chat
//! database holds is read and written here, pull requests are opened and looked
//! up here, the web is searched here ([`web_search`]), and Kusto is asked here
//! ([`crate::kusto`]). Projects ([`projects`]), artifacts and comments ([`documents`])
//! are read and changed here too, the question cards of a chat are kept here
//! ([`questions`]), and a turn that runs here has its comments
//! marked resolved here ([`resolved_comments`]). The chat's timers and pull request watches are set here when
//! this process owns them ([`Timers`]), and so are the sandboxes and other
//! servers asked and changed ([`machines`]) and the messages chats send each
//! other ([`Messages`]). The canvas tools and those that canvas extensions bring
//! run in [`crate::canvas_extensions`], and `browser` drives the browsers this
//! process has ([`Browsers`]). The few operations
//! only Node can answer (another server's chats, the dashboard, a chat's pull
//! request links) are asked of it one by one (`agent-tool-op`). Every other tool runs whole in Node
//! (`agent-tool-call`). A tool the user has to approve runs here only once Node,
//! which asks the user, has said so (`agent-tool-approval`). The scripts of a turn that runs here run here
//! too ([`scripts`]).
//!
//! The rules that keep changes to one chat's decision cards apart hold one lock
//! per process, so Node runs its own such changes here too (`run`).
//!
//! Nothing here logs what a call carries.

mod browser;
mod documents;
mod machines;
mod messages;
mod projects;
pub(crate) mod questions;
mod resolved_comments;
pub(crate) mod scripts;
mod timers;
mod web_search;

use std::collections::HashMap;
use std::sync::{Arc, Mutex, MutexGuard, OnceLock, PoisonError};

use coc_base::store_owner::StoreId;
use coc_base::CancellationToken;
use coc_native_core::agent_rules;
use coc_native_core::canvas::{js, CanvasStore};
use coc_native_core::canvas_extensions::Owner;
use coc_native_core::dreams::now_millis;
use coc_native_core::llm_tools::kusto::ROW_SAMPLE;
use coc_native_core::llm_tools::{self, Host, HostFuture, ToolError, ToolResult};
use coc_native_core::mcp_bridge::{BridgeRegistration, HostRequest, McpBridge, ToolHost};
use coc_native_core::ralph::json::Js;
use coc_native_core::sqlite::process_reads::{ProcessFilter, RecentFilter};
use coc_native_core::sqlite::process_search::{search_conversations, SearchFilter, SearchHit};
use coc_native_core::sqlite::{Database, Error as SqliteError};
use coc_native_core::store::chat_pads::{ChatPads, PadError};
use coc_native_core::store::process_index::{recent_json, summaries_json, ReplyPreviews};
use coc_native_core::store::process_ops::{
    get_conversation_turns_json, get_process_head_json, get_workspaces_json, update_process_json,
};
use coc_native_core::transcripts::json::Json;
use serde::Deserialize;
use serde_json::{json, Value};

use crate::canvas_extensions::{CanvasExtensions, TOOLS as CANVAS_TOOLS};
use crate::chat_database::ChatDatabase;
use crate::decisions;
use crate::internal::{ChannelError, ErrorCode, Registry};
use crate::kusto::{self, CanvasRun, Kusto, NotSaved, Overrides, Query};
use crate::mcp_client::McpClients;
use crate::pull_request_lookup::Lookup;
use crate::pull_request_opener::{remote_url, Opener};
use crate::rpc::{self, Upstream};
use crate::services::linked_plans::LinkedPlans;
use crate::services::thread_moves::ThreadMoves;
use crate::transforms::Transforms;

pub use browser::Browsers;
pub use machines::Machines;
use messages::Images;
pub use messages::Messages;
use resolved_comments::Resolving;
pub use timers::Timers;

/// What Node may run here by name (`run`).
const SHARED: [&str; 4] = [
    "browser.forget",
    "decisions.answer",
    "decisions.postAuthRefusal",
    "decisions.clearAuthRefusal",
];
/// The tools whose work is given up when their turn ends, so that a stopped
/// turn keeps no late result.
const END_WITH_TURN: [&str; 5] =
    ["app_preview", "browser", "kusto_query", "execute_kusto_query", "execute_kusto_command"];
/// SQLite's code for a query it cannot parse.
const SQLITE_ERROR: i32 = 1;

/// One tool of a turn.
#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Tool {
    pub name: String,
    pub description: String,
    pub input_schema: Value,
    /// Set for a tool answered here: the ids the model may not choose, such as
    /// `processId`. Without it Node runs the tool.
    pub context: Option<Value>,
    /// The user has to approve each call. Node asks: a tool that runs there
    /// does it itself.
    #[serde(default)]
    pub approval: bool,
    /// Set for a `run_tool_script` whose scripts run here.
    #[serde(default)]
    pub scripts: Option<scripts::Scripts>,
}

impl Tool {
    /// Those of [`END_WITH_TURN`], and the ones that run in canvas extensions.
    fn ends_with_turn(&self) -> bool {
        let name = self.name.as_str();
        let extension = self.context.as_ref().is_some_and(|own| own["canvasExtension"].is_string());
        END_WITH_TURN.contains(&name) || CANVAS_TOOLS.contains(&name) || extension
    }
}

/// The tools a registration offers now. One turn after another uses it when the
/// agent's process stays.
#[derive(Default)]
struct Offered {
    /// Names the turn to Node. `None` between turns.
    turn: Option<String>,
    tools: Vec<Tool>,
    /// Ends the turn's scripts and the calls that end with it.
    stop: CancellationToken,
}

impl Offered {
    fn new(turn: &str, tools: Vec<Tool>, stop: CancellationToken) -> Self {
        Self { turn: Some(turn.to_owned()), tools, stop }
    }
}

impl Drop for Offered {
    fn drop(&mut self) {
        self.stop.cancel();
    }
}

struct Registration {
    bridge: BridgeRegistration,
    offered: Arc<Mutex<Offered>>,
}

impl Drop for Registration {
    fn drop(&mut self) {
        // A call that still runs keeps the tools themselves.
        *lock(&self.offered) = Offered::default();
    }
}

struct Inner {
    bridge: McpBridge,
    chats: ChatDatabase,
    mcp: McpClients,
    pull_requests: Opener,
    lookup: Lookup,
    transforms: Option<Transforms>,
    kusto: Kusto,
    timers: Timers,
    machines: OnceLock<Machines>,
    canvas_extensions: OnceLock<CanvasExtensions>,
    messages: OnceLock<Messages>,
    linked_plans: OnceLock<LinkedPlans>,
    thread_moves: OnceLock<ThreadMoves>,
    browsers: OnceLock<Browsers>,
    node: OnceLock<Upstream>,
    registrations: Mutex<HashMap<String, Registration>>,
    /// The comments the turns that run here are resolving, by turn.
    resolving: Mutex<HashMap<String, Resolving>>,
}

#[derive(Clone)]
pub struct AgentTools(Arc<Inner>);

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

/// An MCP `CallToolResult` with one text.
fn text_result(text: impl Into<String>, is_error: bool) -> Value {
    json!({ "content": [{ "type": "text", "text": text.into() }], "isError": is_error })
}

fn database_closed() -> ToolError {
    ToolError::new("the chat database is not open yet")
}

fn turn_ended(tool: &str) -> Value {
    text_result(format!("The turn has ended; cannot call tool \"{tool}\""), true)
}

/// A tool's value as an MCP `CallToolResult`, as coc's `normalizeToolResult`.
pub(crate) fn tool_result(value: &Js) -> Value {
    match value {
        Js::Undef | Js::Null => text_result("", false),
        Js::Str(text) => text_result(text.as_str(), false),
        value => {
            let text = || text_result(value.stringify().unwrap_or_default(), false);
            match agent_rules::run("tool.result", value) {
                Ok(result) if !result.is_nullish() => {
                    serde_json::from_str(&result.to_json()).unwrap_or_else(|_| text())
                }
                _ => text(),
            }
        }
    }
}

impl AgentTools {
    /// `mcp` holds the MCP connections of the scripts that run here. With
    /// `transforms` the model of `system_one` is asked here, else by Node.
    pub fn new(
        chats: ChatDatabase,
        mcp: McpClients,
        transforms: Option<Transforms>,
        kusto: Kusto,
        timers: Timers,
    ) -> Self {
        Self(Arc::new(Inner {
            bridge: McpBridge::default(),
            chats,
            mcp,
            pull_requests: Opener::default(),
            lookup: Lookup::default(),
            transforms,
            kusto,
            timers,
            machines: OnceLock::new(),
            canvas_extensions: OnceLock::new(),
            messages: OnceLock::new(),
            linked_plans: OnceLock::new(),
            thread_moves: OnceLock::new(),
            browsers: OnceLock::new(),
            node: OnceLock::new(),
            registrations: Mutex::default(),
            resolving: Mutex::default(),
        }))
    }

    /// The sandboxes and servers whose tools run here; without them Node answers
    /// for those.
    pub fn with_machines(self, machines: Machines) -> Self {
        let _ = self.0.machines.set(machines);
        self
    }

    /// The canvas extensions whose tools run here; without them Node runs
    /// those.
    pub fn with_canvas_extensions(self, extensions: Option<CanvasExtensions>) -> Self {
        if let Some(extensions) = extensions {
            let _ = self.0.canvas_extensions.set(extensions);
        }
        self
    }

    /// Send the chats' messages with what this process owns.
    pub fn with_messages(self, messages: Messages) -> Self {
        let _ = self.0.messages.set(messages);
        self
    }

    /// What starts linked pull requests; without it they can't be proposed.
    pub fn with_linked_plans(self, plans: Option<LinkedPlans>) -> Self {
        if let Some(plans) = plans {
            let _ = self.0.linked_plans.set(plans);
        }
        self
    }

    /// What moves threads to other servers; without it `move_thread` fails.
    pub fn with_thread_moves(self, moves: Option<ThreadMoves>) -> Self {
        if let Some(moves) = moves {
            let _ = self.0.thread_moves.set(moves);
        }
        self
    }

    /// The browsers of the `browser` tool; without them Node runs it.
    pub fn with_browsers(self, browsers: Option<Browsers>) -> Self {
        if let Some(browsers) = browsers {
            let _ = self.0.browsers.set(browsers);
        }
        self
    }

    /// The Node server that runs the other tools.
    pub fn connect(&self, node: &Upstream) {
        let _ = self.0.node.set(node.clone());
    }

    /// Offer a turn's `tools` under a new token. `id` names the registration
    /// for the calls below; `turn` names the turn to Node.
    pub fn register(
        &self,
        id: &str,
        turn: &str,
        tools: Vec<Tool>,
    ) -> std::io::Result<BridgeRegistration> {
        self.serve(id, Offered::new(turn, tools, CancellationToken::new()))
    }

    fn serve(&self, id: &str, offered: Offered) -> std::io::Result<BridgeRegistration> {
        let offered = Arc::new(Mutex::new(offered));
        let (this, held) = (self.clone(), Arc::clone(&offered));
        let host: ToolHost = Arc::new(move |request| {
            let (this, offered) = (this.clone(), Arc::clone(&held));
            Box::pin(async move { Ok(this.answer(&offered, request).await) })
        });
        let registration = self.0.bridge.register(host)?;
        let held = Registration { bridge: registration.clone(), offered };
        if let Some(old) = lock(&self.0.registrations).insert(id.to_owned(), held) {
            self.0.bridge.unregister(&old.bridge.token);
        }
        Ok(registration)
    }

    /// Offer the next turn's tools under the same token; false for an unknown
    /// registration.
    pub fn replace(&self, id: &str, turn: &str, tools: Vec<Tool>) -> bool {
        let registrations = lock(&self.0.registrations);
        let Some(registration) = registrations.get(id) else { return false };
        *lock(&registration.offered) = Offered::new(turn, tools, CancellationToken::new());
        true
    }

    /// The turn has ended: its tools can't be called any more. Does nothing
    /// once the next turn's are offered.
    pub fn end(&self, id: &str, turn: &str) {
        if let Some(registration) = lock(&self.0.registrations).get(id) {
            let mut offered = lock(&registration.offered);
            if offered.turn.as_deref() == Some(turn) {
                *offered = Offered::default();
            }
        }
    }

    pub fn unregister(&self, id: &str) {
        if let Some(registration) = lock(&self.0.registrations).remove(id) {
            self.0.bridge.unregister(&registration.bridge.token);
        }
    }

    /// [`Self::unregister`] once `turn` has ended; does nothing when the next
    /// turn's tools are offered already.
    pub fn close(&self, id: &str, turn: &str) {
        let mut registrations = lock(&self.0.registrations);
        let current = registrations
            .get(id)
            .is_some_and(|known| lock(&known.offered).turn.as_deref() == Some(turn));
        if current {
            if let Some(registration) = registrations.remove(id) {
                self.0.bridge.unregister(&registration.bridge.token);
            }
        }
    }

    /// Offer a turn's `tools` to the chat's agent, under the address and token
    /// it already has when its process stayed ([`Self::end`]). `stop` fires when
    /// the user stops the turn, whose agent may take a while longer to end.
    pub fn offer(
        &self,
        chat: &str,
        turn: &str,
        tools: Vec<Tool>,
        stop: &CancellationToken,
    ) -> std::io::Result<BridgeRegistration> {
        let offered = Offered::new(turn, tools, stop.child_token());
        if let Some(known) = lock(&self.0.registrations).get(chat) {
            *lock(&known.offered) = offered;
            return Ok(known.bridge.clone());
        }
        self.serve(chat, offered)
    }

    async fn answer(&self, offered: &Mutex<Offered>, request: HostRequest) -> Value {
        match request {
            HostRequest::List => {
                let offered = lock(offered);
                let tools = offered.tools.iter().map(|tool| {
                    json!({
                        "name": tool.name,
                        "description": tool.description,
                        "inputSchema": tool.input_schema,
                    })
                });
                json!({ "tools": tools.collect::<Vec<_>>() })
            }
            HostRequest::Call { name, arguments } => {
                let (turn, tool, stop) = {
                    let offered = lock(offered);
                    let tool = offered.tools.iter().find(|tool| tool.name == name).cloned();
                    (offered.turn.clone(), tool, offered.stop.clone())
                };
                match (turn, tool) {
                    (Some(turn), Some(mut tool)) => match tool.scripts.take() {
                        Some(scripts) => match self.approve(&turn, &tool, None, &arguments).await {
                            Ok(()) => self.run_script(&turn, scripts, &arguments, &stop).await,
                            Err(refusal) => refusal,
                        },
                        None if tool.ends_with_turn() => tokio::select! {
                            answer = self.call(&turn, &tool, None, &arguments) => answer,
                            () = stop.cancelled() => turn_ended(&name),
                        },
                        None => self.call(&turn, &tool, None, &arguments).await,
                    },
                    (Some(_), None) => text_result(format!("Unknown tool: {name}"), true),
                    (None, _) => turn_ended(&name),
                }
            }
        }
    }

    /// Settle whether a call may run here; the refusal is its answer. Anything
    /// but a clear yes refuses. `id` is the call's row on the live turn.
    async fn approve(
        &self,
        turn: &str,
        tool: &Tool,
        id: Option<&str>,
        arguments: &Value,
    ) -> Result<(), Value> {
        if !tool.approval {
            return Ok(());
        }
        let call = json!({ "turn": turn, "id": id, "name": tool.name, "arguments": arguments });
        match self.ask_node("agent-tool-approval", &call).await {
            Ok(answer) if answer["allowed"] == true => Ok(()),
            Ok(refusal) if refusal["content"].is_array() => Err(refusal),
            Ok(_) => Err(text_result("the CoC server did not say whether the call may run", true)),
            Err(error) => Err(text_result(error.message, true)),
        }
    }

    /// Run one tool of a turn. Answers an MCP `CallToolResult`; a failure is
    /// one with `isError`.
    async fn call(&self, turn: &str, tool: &Tool, id: Option<&str>, arguments: &Value) -> Value {
        if tool.context.is_some() {
            if let Err(refusal) = self.approve(turn, tool, id, arguments).await {
                return refusal;
            }
        }
        let result = match &tool.context {
            Some(context) => {
                let (args, context) = (Js::from_value(arguments), Js::from_value(context));
                let host = ServerHost { tools: self, node_turn: Some((turn, &tool.name)) };
                host.run(&tool.name, &args, context).await.map(|value| tool_result(&value))
            }
            None => {
                let call = json!({ "turn": turn, "name": tool.name, "arguments": arguments });
                self.ask_node("agent-tool-call", &call).await
            }
        };
        result.unwrap_or_else(|error| text_result(error.message, true))
    }

    fn data_dir(&self) -> Result<String, ToolError> {
        let data_dir = self.0.chats.data_dir().ok_or_else(database_closed)?;
        Ok(data_dir.to_string_lossy().into_owned())
    }

    /// Run one tool of `turn` that is answered here, whose result comes as it is.
    pub(crate) async fn run_tool(&self, turn: &str, tool: &Tool, args: &Js) -> ToolResult {
        let context = tool.context.as_ref().map_or(Js::Undef, Js::from_value);
        let host = ServerHost { tools: self, node_turn: Some((turn, &tool.name)) };
        host.run(&tool.name, args, context).await
    }

    fn linked_plans(&self) -> Result<&LinkedPlans, ToolError> {
        let missing = || ToolError::new("this server can't carry linked pull requests");
        self.0.linked_plans.get().ok_or_else(missing)
    }

    fn thread_moves(&self) -> Result<&ThreadMoves, ToolError> {
        let missing = || ToolError::new("this server can't move threads");
        self.0.thread_moves.get().ok_or_else(missing)
    }

    fn node(&self) -> Result<&Upstream, ToolError> {
        self.0.node.get().ok_or_else(|| ToolError::new("the CoC server is still starting"))
    }

    /// Waits as long as it takes: the tool may be asking the user.
    async fn ask_node(&self, query: &str, body: &Value) -> Result<Value, ToolError> {
        rpc::query_and_wait(self.node()?, query, body)
            .await
            .map_err(|error| ToolError::new(format!("the CoC server did not answer: {error}")))
    }

    /// Read or write the chat database on a blocking thread.
    async fn database<T: Send + 'static>(
        &self,
        work: impl FnOnce(&Database) -> Result<T, SqliteError> + Send + 'static,
    ) -> Result<T, ToolError> {
        let database = self.0.chats.get().ok_or_else(database_closed)?;
        tokio::task::spawn_blocking(move || work(&database))
            .await
            .map_err(|error| ToolError::new(error.to_string()))?
            .map_err(|error| ToolError::new(error.to_string()))
    }

    /// Every repo and project of this server and the registered ones, as the
    /// tools list them.
    pub(crate) async fn directory(&self) -> ToolResult {
        let (host, context) = (ServerHost { tools: self, node_turn: None }, Js::obj(Vec::new()));
        host.bound(&context).answer("directory.list", Vec::new()).await
    }

    /// An operation on the machines chats run on, for a caller that is no chat.
    pub(crate) async fn machine(&self, op: &str, args: Vec<Js>) -> ToolResult {
        let (host, context) = (ServerHost { tools: self, node_turn: None }, Js::obj(Vec::new()));
        let answer = host.bound(&context).machine_answer(op, &args).await;
        answer.unwrap_or_else(|| {
            Err(ToolError::new("this CoC server does not keep the sandboxes and other servers"))
        })
    }

    /// The operations Node calls.
    pub fn register_channel(&self, registry: &mut Registry) {
        let store = StoreId::AgentTools.as_str();
        #[derive(Deserialize)]
        struct Body {
            id: String,
            turn: String,
            tools: Vec<Tool>,
        }
        let offered = |body: Value| {
            serde_json::from_value::<Body>(body)
                .map_err(|error| ChannelError::new(ErrorCode::InvalidArgument, error.to_string()))
        };
        let text = |body: &Value, key: &str| body[key].as_str().unwrap_or_default().to_owned();
        let this = self.clone();
        registry.register(store, "register", move |body| {
            let (this, body) = (this.clone(), offered(body));
            async move {
                let Body { id, turn, tools } = body?;
                let made = this.register(&id, &turn, tools).map_err(|error| {
                    let message = format!("the agent tool endpoint can't start: {error}");
                    ChannelError::new(ErrorCode::Internal, message)
                })?;
                Ok(json!({
                    "token": made.token, "endpoint": made.endpoint, "mcpUrl": made.mcp_url,
                }))
            }
        });
        let this = self.clone();
        registry.register(store, "replace", move |body| {
            let (this, body) = (this.clone(), offered(body));
            async move {
                let Body { id, turn, tools } = body?;
                match this.replace(&id, &turn, tools) {
                    true => Ok(Value::Null),
                    false => Err(ChannelError::new(
                        ErrorCode::NotFound,
                        "the chat's tools are not registered any more",
                    )),
                }
            }
        });
        let this = self.clone();
        registry.register(store, "end", move |body| {
            this.end(&text(&body, "id"), &text(&body, "turn"));
            async { Ok(Value::Null) }
        });
        let this = self.clone();
        registry.register(store, "unregister", move |body| {
            this.unregister(&text(&body, "id"));
            async { Ok(Value::Null) }
        });
        let this = self.clone();
        registry.register(store, "run", move |body| {
            let this = this.clone();
            async move {
                let tool =
                    SHARED.into_iter().find(|tool| body["tool"] == *tool).ok_or_else(|| {
                        ChannelError::new(ErrorCode::InvalidArgument, "not an operation run here")
                    })?;
                let (args, context) =
                    (Js::from_value(&body["args"]), Js::from_value(&body["context"]));
                Ok(match this.run_shared(tool, &args, context).await {
                    Ok(value) => json!({ "ok": value.stringify() }),
                    Err(error) => json!({ "error": error.message }),
                })
            }
        });
    }

    /// Run the operation `tool`, one of [`SHARED`], for no turn.
    pub(crate) async fn run_shared(&self, tool: &str, args: &Js, context: Js) -> ToolResult {
        ServerHost { tools: self, node_turn: None }.run(tool, args, context).await
    }
}

/// What one call reads and changes outside itself.
struct ServerHost<'a> {
    tools: &'a AgentTools,
    /// The turn and tool Node knows the call by; `None` when Node made the call.
    node_turn: Option<(&'a str, &'a str)>,
}

impl ServerHost<'_> {
    async fn run(&self, tool: &str, args: &Js, mut context: Js) -> ToolResult {
        if context.get("nowMs").is_none() {
            context.set("nowMs", Js::Num(now_millis() as f64));
        }
        // The context is the turn's; what a tool keeps by its call is not.
        if context.get("toolCallId").is_none() {
            context.set("toolCallId", Js::Str(uuid::Uuid::new_v4().to_string()));
        }
        let chat = context.prop("processId").js_string();
        if tool == "reply_page_comment" {
            return self.tools.reply_page_comment(args, &context).await;
        }
        if tool == "app_preview" {
            let browsers = self.tools.0.browsers.get();
            let browsers = browsers.ok_or_else(|| ToolError::new("no browser runs here"))?;
            return browsers.server.app(&context, args).await.map_err(ToolError::new);
        }
        let extension = text(&context, "canvasExtension");
        if extension.is_some() || CANVAS_TOOLS.contains(&tool) {
            let extensions = self.tools.0.canvas_extensions.get();
            let extensions = extensions.ok_or_else(|| ToolError::new("no canvases run here"))?;
            let owner =
                Owner { workspace_id: context.prop("workspaceId").js_string(), process_id: chat };
            return Ok(match extension {
                Some(key) => extensions.session_tool(owner, &key, tool, args.clone()).await,
                None => extensions.tool(owner, tool, args.clone()).await,
            });
        }
        // As the model saw the page when it made the call, however long that waits.
        let takeovers = (self.tools.0.browsers.get().filter(|_| tool == "browser"))
            .map(|browsers| browsers.desktop.takeovers(&context));
        let host = BoundHost { takeovers, ..self.bound(&context) };
        llm_tools::run(tool, args, &context, &host).await
    }

    fn bound<'a>(&'a self, context: &'a Js) -> BoundHost<'a> {
        BoundHost {
            host: self,
            chat: context.prop("processId").js_string(),
            context,
            takeovers: None,
            shown_project: Mutex::default(),
            images: Mutex::default(),
        }
    }

    async fn node(&self, op: &str, args: Vec<Js>) -> ToolResult {
        let unknown = || ToolError::new(format!("unknown operation {op}"));
        let (turn, tool) = self.node_turn.ok_or_else(unknown)?;
        let request = llm_tools::host_request(op, args);
        let body = json!({ "turn": turn, "tool": tool, "request": request });
        let answer = self.tools.ask_node("agent-tool-op", &body).await?;
        llm_tools::host_answer(answer.as_str().unwrap_or_default())
    }
}

/// [`ServerHost`] for the chat a call is bound to.
struct BoundHost<'a> {
    host: &'a ServerHost<'a>,
    chat: String,
    context: &'a Js,
    /// How often the user had taken the browser over when a `browser` call came.
    takeovers: Option<f64>,
    /// The other project that `project_threads` was asked for.
    shown_project: Mutex<Option<String>>,
    images: Mutex<Images>,
}

async fn off_thread<T: Send + 'static>(
    work: impl FnOnce() -> T + Send + 'static,
) -> Result<T, ToolError> {
    tokio::task::spawn_blocking(work).await.map_err(|error| ToolError::new(error.to_string()))
}

fn parsed(json: &str) -> Js {
    Js::parse(json).unwrap_or(Js::Undef)
}

fn text(value: &Js, key: &str) -> Option<String> {
    match value.prop(key) {
        Js::Str(text) if !text.is_empty() => Some(text),
        _ => None,
    }
}

fn number(value: &Js, key: &str) -> Option<i64> {
    value.get(key).filter(|n| !n.is_nullish()).map(|n| n.to_number() as i64)
}

fn flag(value: &Js, key: &str) -> Option<bool> {
    match value.prop(key) {
        Js::Bool(set) => Some(set),
        _ => None,
    }
}

/// The fields of a turn a transcript shows, as coc's `transcriptTurn`.
fn transcript_turn(turn: &Js) -> Js {
    let pick = |value: &Js, keys: &[&str]| {
        Js::obj(keys.iter().map(|key| (*key, value.prop(key))).collect())
    };
    let mut out = pick(turn, &["role", "content", "turnIndex", "deletedAt"]);
    if let Js::Arr(calls) = turn.prop("toolCalls") {
        let calls =
            calls.iter().map(|call| pick(call, &["name", "args", "status", "result", "error"]));
        out.set("toolCalls", Js::Arr(calls.collect()));
    }
    out
}

fn search_hit(hit: SearchHit) -> Js {
    Js::obj(vec![
        ("processId", Js::Str(hit.process_id)),
        ("snippet", Js::Str(hit.snippet)),
        ("processTitle", Js::opt_str(hit.process_title.as_deref())),
        ("promptPreview", Js::Str(hit.prompt_preview.unwrap_or_default())),
        ("processStatus", Js::Str(hit.process_status)),
        ("startTime", Js::Str(hit.start_time)),
        ("turnIndex", Js::Num(hit.turn_index as f64)),
        ("role", Js::Str(hit.role)),
        ("timestamp", Js::Str(hit.timestamp)),
    ])
}

/// The workspace asked for, an empty id included: that one has no chats.
fn workspace(filter: &Js) -> Option<String> {
    match filter.prop("workspaceId") {
        Js::Str(id) => Some(id),
        _ => None,
    }
}

fn search_filter(filter: &Js) -> SearchFilter {
    SearchFilter {
        workspace_id: workspace(filter),
        since: text(filter, "since"),
        until: text(filter, "until"),
        limit: number(filter, "limit").unwrap_or(50),
        offset: number(filter, "offset").unwrap_or(0),
        include_archived: flag(filter, "includeArchived") == Some(true),
        earlier_in: text(filter, "earlierIn"),
        ..Default::default()
    }
}

/// Words the full-text index cannot parse match no message.
fn search(database: &Database, query: &str, filter: &Js) -> Result<Js, SqliteError> {
    let (hits, total) = match search_conversations(database, query, &search_filter(filter)) {
        Ok(page) => (page.results, page.total),
        Err(error) if error.extended_code() == Some(SQLITE_ERROR) => (Vec::new(), 0),
        Err(error) => return Err(error),
    };
    Ok(Js::obj(vec![
        ("results", Js::Arr(hits.into_iter().map(search_hit).collect())),
        ("total", Js::Num(total as f64)),
    ]))
}

fn recent(database: &Database, filter: &Js) -> Result<Js, SqliteError> {
    let filter = RecentFilter {
        workspace_id: text(filter, "workspaceId"),
        since: text(filter, "since"),
        until: text(filter, "until"),
        exclude_process_id: text(filter, "excludeProcessId"),
        limit: number(filter, "limit").unwrap_or(10).clamp(1, 100),
        offset: number(filter, "offset").unwrap_or(0).max(0),
        include_archived: flag(filter, "includeArchived") == Some(true),
    };
    recent_json(database, &filter).map(|json| parsed(&json))
}

pub(crate) fn summaries(database: &Database, filter: &Js) -> Result<Js, SqliteError> {
    let filter = ProcessFilter {
        workspace_id: workspace(filter),
        process_type: text(filter, "type"),
        since: text(filter, "since"),
        until: text(filter, "until"),
        limit: number(filter, "limit"),
        offset: number(filter, "offset"),
        archived: flag(filter, "archived"),
        ..Default::default()
    };
    // When a running chat last wrote is only known in Node, and no tool shows it.
    summaries_json(database, &ReplyPreviews::default(), &filter, &HashMap::new())
        .map(|json| parsed(&json))
}

/// A chat's record without its turns.
fn head(database: &Database, id: &str) -> Result<Option<Js>, SqliteError> {
    Ok(get_process_head_json(database, id, true)?.map(|json| parsed(&json)))
}

fn workspace_name(database: &Database, id: &str) -> Result<Js, SqliteError> {
    let workspaces = parsed(&get_workspaces_json(database)?);
    let Js::Arr(workspaces) = workspaces else { return Ok(Js::Undef) };
    let found = workspaces.iter().find(|workspace| workspace.prop("id") == Js::str(id));
    Ok(found.map_or(Js::Undef, |workspace| workspace.prop("name")))
}

impl BoundHost<'_> {
    fn data_dir(&self) -> Result<String, ToolError> {
        self.host.tools.data_dir()
    }

    /// Runs the query for a canvas of the chat's repo and stores how it went.
    async fn run_canvas(&self, id: &str, asked: &Js) -> ToolResult {
        let refused = |reason: &str, error: Js| {
            Ok(Js::obj(vec![
                ("ok", Js::Bool(false)),
                ("reason", Js::str(reason)),
                ("error", error),
            ]))
        };
        let tools = self.host.tools;
        let data_dir = self.data_dir()?;
        let workspace = self.context.prop("workspaceId").js_string();
        let (folder, id) = (data_dir.clone(), id.to_owned());
        let record = off_thread(move || CanvasStore::new(&folder).get_canvas(&workspace, &id));
        let record = record.await?.map_err(|error| ToolError::new(error.message))?;
        let Some(record) = record else { return refused("not-found", Js::Undef) };
        let asked = Query::of(asked, "query");
        let overrides = Overrides {
            query: Some(asked.text),
            cluster_url: Some(asked.cluster_url),
            database: Some(asked.database),
        };
        let Ok(run) = CanvasRun::of(record, overrides) else {
            return refused("wrong-type", Js::Undef);
        };
        let outcome = async {
            let settings = kusto::Settings::ask(tools.node().map_err(|error| error.message)?);
            tools.0.kusto.query(&settings.await?, run.query()?).await
        };
        let outcome = outcome.await;
        match off_thread(move || run.save(&data_dir, "ai", outcome)).await? {
            Ok((canvas, mut state)) => {
                // The tool shows the model a few rows; the canvas has them all.
                let rows = js::get(&state, "rows").and_then(Json::as_array).unwrap_or_default();
                let sample = rows.iter().take(ROW_SAMPLE).cloned().collect();
                js::set(&mut state, "rows", Json::Arr(sample));
                let field = |key| (key, js::get(&canvas, key).map_or(Js::Undef, kusto::to_js));
                Ok(Js::obj(vec![
                    ("ok", Js::Bool(true)),
                    ("canvas", Js::obj(["id", "title", "revision", "type"].map(field).to_vec())),
                    ("state", kusto::to_js(&state)),
                ]))
            }
            Err(NotSaved::Changed(_)) => refused(
                "revision-conflict",
                Js::str("Canvas changed while the query was running. Reload before running again."),
            ),
            Err(NotSaved::Failed(error)) => refused("persist-failed", Js::Str(error)),
            Err(NotSaved::WrongType) => refused("wrong-type", Js::Undef),
        }
    }

    async fn answer(&self, op: &str, args: Vec<Js>) -> ToolResult {
        if let Some(answer) = self.timer_answer(op, &args).await {
            return answer;
        }
        if let Some(answer) = self.project_answer(op, &args).await {
            return answer;
        }
        if let Some(answer) = self.document_answer(op, &args).await {
            return answer;
        }
        if let Some(answer) = self.machine_answer(op, &args).await {
            return answer;
        }
        if let Some(answer) = self.message_answer(op, &args).await {
            return answer;
        }
        if let Some(answer) = self.question_answer(op, &args).await {
            return answer;
        }
        if let Some(answer) = self.browser_answer(op, &args).await {
            return answer;
        }
        let tools = self.host.tools;
        let mut args = args.into_iter();
        let mut next = || args.next().unwrap_or(Js::Undef);
        match op {
            "decisions.load" => {
                let chat = self.chat.clone();
                let head = tools.database(move |database| head(database, &chat)).await?;
                Ok(head.map_or(Js::Null, |head| match head.prop("decisions") {
                    Js::Undef => Js::Arr(Vec::new()),
                    decisions => decisions,
                }))
            }
            "decisions.save" => {
                let updates = Js::obj(vec![("decisions", next())]).to_json();
                let chat = self.chat.clone();
                let keys = ["decisions".to_owned()];
                tools
                    .database(move |database| update_process_json(database, &chat, &updates, &keys))
                    .await?;
                if let Some(node) = tools.0.node.get() {
                    let changed = json!({ "chatId": self.chat, "change": "updated" });
                    rpc::send_event(node, "chat-changed", &changed).await;
                }
                Ok(Js::Undef)
            }
            "chats.search" => {
                let (query, filter) = (next().js_string(), next());
                tools.database(move |database| search(database, &query, &filter)).await
            }
            "chats.recent" => {
                let filter = next();
                tools.database(move |database| recent(database, &filter)).await
            }
            "chats.summaries" => {
                let filter = next();
                tools.database(move |database| summaries(database, &filter)).await
            }
            "chats.process" => {
                let id = next().js_string();
                let head = tools.database(move |database| head(database, &id)).await?;
                Ok(head.unwrap_or(Js::Undef))
            }
            "chats.turns" => {
                let id = next().js_string();
                let turns = tools
                    .database(move |database| get_conversation_turns_json(database, &id))
                    .await?;
                let Js::Arr(turns) = parsed(&turns) else { return Ok(Js::Undef) };
                Ok(Js::Arr(turns.iter().map(transcript_turn).collect()))
            }
            "workspaces.name" => {
                let id = next().js_string();
                tools.database(move |database| workspace_name(database, &id)).await
            }
            "git.remoteUrl" => remote_url(next().js_string()).await.map(Js::Str),
            "pullRequests.create" => tools.0.pull_requests.create(tools.node()?, next()).await,
            "pullRequests.query" => tools.0.lookup.query(tools.node()?, &next()).await.map(Js::Str),
            "tavily.apiKey" => match tools.0.chats.data_dir() {
                Some(data_dir) => Ok(web_search::api_key(&data_dir).await),
                None => Err(database_closed()),
            },
            "tavily.search" => web_search::search(self.context, &next()).await,
            "pad.set" => {
                let (key, value) = (next(), next());
                let chat = self.chat.clone();
                let workspace = self.context.prop("workspaceId").js_string();
                let data_dir = tools.0.chats.data_dir().unwrap_or_default();
                let set = tools.database(move |database| {
                    let pads = ChatPads::new(database.clone(), data_dir.to_string_lossy())?;
                    match pads.set_value(&workspace, &chat, &key, value, "ai") {
                        Err(PadError::Database(error)) => Err(error),
                        Err(PadError::Invalid(message)) => Ok(Err(message)),
                        Ok(set) => Ok(Ok(set)),
                    }
                });
                set.await?.map_err(|message| ToolError {
                    message,
                    name: Some("PadValidationError".to_owned()),
                    host_id: None,
                })
            }
            "kusto.query" | "kusto.command" => {
                let asked = next();
                let settings = kusto::Settings::ask(tools.node()?).await.map_err(ToolError::new)?;
                let answer = match op {
                    "kusto.query" => {
                        tools.0.kusto.query(&settings, Query::of(&asked, "query")).await
                    }
                    _ => tools.0.kusto.command(&settings, Query::of(&asked, "command")).await,
                };
                Ok(kusto::to_js(&answer.map_err(ToolError::new)?.into_json()))
            }
            "kusto.runCanvas" => self.run_canvas(&next().js_string(), &next()).await,
            "decisions.evaluate" => match (&tools.0.transforms, tools.0.node.get()) {
                (Some(transforms), Some(node)) => {
                    let (state, questions) = (next(), next());
                    let folder = self.context.prop("workingDirectory").js_string();
                    Ok(decisions::evaluate(transforms, node, state, questions, &folder, true).await)
                }
                _ => self.host.node(op, args.collect()).await,
            },
            _ => self.host.node(op, args.collect()).await,
        }
    }
}

impl Host for BoundHost<'_> {
    fn call<'a>(&'a self, op: &'a str, args: Vec<Js>) -> HostFuture<'a> {
        Box::pin(self.answer(op, args))
    }
}
