//! CoC's own connections to a turn's MCP servers, for the scripts of
//! `run_tool_script` (`mcp_list_tools` and `mcp_call`).
//!
//! One [`McpScope`] owns the connections of one chat turn, or of one script
//! run outside a chat. It connects to a server on its first use, shares the
//! connection between the scope's scripts and ends all of them on
//! [`McpScope::close`]. Nothing is kept across scopes.
//!
//! - [`session`]: one connection: the handshake, requests with their deadline
//!   and cancellation, and the messages of the peer.
//! - [`stdio`], [`http`] (Streamable HTTP) and [`sse`] (the older HTTP+SSE):
//!   how messages travel.
//!
//! A remote server gets its configured headers, or a still valid access token
//! from the Copilot CLI's OAuth cache. The cache is never written or
//! refreshed: a server that answers 401 fails with `auth-required: <server>`.
//!
//! Behaviour and error texts are those of the `@modelcontextprotocol/sdk`
//! client that coc's `llm-tools/mcp-script-tools.ts` uses.

mod events;
mod fetch;
mod http;
mod output;
mod session;
mod sse;
mod stdio;

use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::time::Duration;

use coc_base::CancellationToken;
use tokio::sync::watch;

use crate::transcripts::json::Json;
use session::{McpError, Session};

pub const CONNECT_TIMEOUT: Duration = Duration::from_secs(15);

/// How to reach a server.
#[derive(Clone, Debug)]
pub enum Endpoint {
    Stdio {
        command: String,
        args: Vec<String>,
        /// On top of the environment this process passes on.
        env: Vec<(String, String)>,
        cwd: Option<String>,
    },
    Http {
        url: String,
        headers: Vec<(String, String)>,
    },
    Sse {
        url: String,
        headers: Vec<(String, String)>,
    },
}

/// One server a turn may use.
#[derive(Clone, Debug)]
pub struct Server {
    pub name: String,
    pub endpoint: Endpoint,
    /// The tools it may offer; `None` or a `*` for all.
    pub tools: Option<Vec<String>>,
}

#[derive(Clone, Debug)]
pub struct ScopeOptions {
    pub servers: Vec<Server>,
    /// The turn's excluded tools, by any name of [`tool_filter_names`].
    pub excluded: Vec<String>,
    pub connect_timeout: Duration,
    /// The Copilot CLI's token cache (`~/.copilot/mcp-oauth-config`).
    pub token_cache: PathBuf,
    /// Answer calls with the server's whole result, as canvas extensions get
    /// it, instead of its text.
    pub complete_results: bool,
}

/// A tool as a server lists it.
#[derive(Clone, Debug)]
pub struct Tool {
    pub name: String,
    pub description: Option<String>,
    pub input_schema: Option<Json>,
    output_schema: Option<Json>,
    needs_task: bool,
}

impl Tool {
    fn read(value: &Json) -> Option<Tool> {
        let text = |key| value.get(key).and_then(Json::as_str).map(str::to_owned);
        let support = value.get("execution").and_then(|it| it.get("taskSupport"));
        Some(Tool {
            name: text("name")?,
            description: text("description"),
            input_schema: value.get("inputSchema").cloned(),
            output_schema: value.get("outputSchema").cloned(),
            needs_task: support.and_then(Json::as_str) == Some("required"),
        })
    }

    /// `{name, description?, inputSchema?}`.
    pub fn to_json(&self) -> Json {
        let mut entries = vec![("name".to_owned(), Json::Str(self.name.clone()))];
        if let Some(description) = &self.description {
            entries.push(("description".to_owned(), Json::Str(description.clone())));
        }
        if let Some(schema) = &self.input_schema {
            entries.push(("inputSchema".to_owned(), schema.clone()));
        }
        Json::Obj(entries)
    }
}

/// The names a turn's tool filters may use for an MCP tool: Copilot's
/// `<server>-<tool>`, Claude's `mcp__<server>__<tool>` and `<server>/<tool>`.
pub fn tool_filter_names(server: &str, tool: &str) -> [String; 3] {
    [format!("{server}-{tool}"), format!("mcp__{server}__{tool}"), format!("{server}/{tool}")]
}

struct Connection {
    session: Session,
    tools: tokio::sync::Mutex<Option<Arc<Vec<Tool>>>>,
}

/// `None` while it connects.
type Connecting = watch::Receiver<Option<Result<Arc<Connection>, McpError>>>;

#[derive(Default)]
struct State {
    closed: bool,
    connections: HashMap<String, Connecting>,
}

/// The MCP connections of one turn.
pub struct McpScope {
    options: ScopeOptions,
    excluded: HashSet<String>,
    state: Mutex<State>,
    /// Ends the connecting ones.
    stop: CancellationToken,
}

const CLOSED: &str = "MCP scope is closed";

impl McpScope {
    pub fn new(options: ScopeOptions) -> Self {
        let excluded = options.excluded.iter().cloned().collect();
        Self { options, excluded, state: Mutex::default(), stop: CancellationToken::new() }
    }

    /// The servers scripts may use. Starts nothing.
    pub fn server_names(&self) -> Vec<String> {
        self.options.servers.iter().map(|server| server.name.clone()).collect()
    }

    pub async fn list_tools(
        &self,
        server: &str,
        cancel: &CancellationToken,
    ) -> Result<Vec<Tool>, String> {
        let server = self.server(server)?;
        let connection = self.connect(server, cancel).await?;
        let tools = self.load_tools(server, &connection, cancel).await?;
        Ok(tools.iter().filter(|tool| self.allows(server, &tool.name)).cloned().collect())
    }

    /// What a server that is connected calls itself.
    pub fn server_name(&self, server: &str) -> Option<String> {
        let state = self.lock();
        let connected = state.connections.get(server)?.borrow().clone()?.ok()?;
        connected.session.server_name().map(str::to_owned)
    }

    /// Runs a tool and answers its text (or with `complete_results`, its whole
    /// result as JSON). `args` is an object.
    pub async fn call_tool(
        &self,
        server: &str,
        tool: &str,
        args: Option<Json>,
        cancel: &CancellationToken,
    ) -> Result<String, String> {
        let server = self.server(server)?;
        let name = &server.name;
        if tool.is_empty() {
            return Err(format!("unknown-tool: {name}/"));
        }
        if !self.allows(server, tool) {
            return Err(format!("tool-not-allowed: {name}/{tool}"));
        }
        let connection = self.connect(server, cancel).await?;
        let tools = self.load_tools(server, &connection, cancel).await?;
        let Some(listed) = tools.iter().find(|listed| listed.name == tool) else {
            return Err(format!("unknown-tool: {name}/{tool}"));
        };
        let result = async {
            if listed.needs_task {
                return Err(McpError::rpc(
                    -32600.0,
                    &format!(
                        "Tool \"{tool}\" requires task-based execution. Use client.experimental.tasks.callToolStream() instead."
                    ),
                ));
            }
            let params = Json::Obj(vec![
                ("name".to_owned(), Json::Str(tool.to_owned())),
                ("arguments".to_owned(), args.unwrap_or(Json::Obj(Vec::new()))),
            ]);
            let result = connection
                .session
                .request("tools/call", Some(&params), session::REQUEST_TIMEOUT, cancel)
                .await?;
            output::check(listed, &result)?;
            Ok(result)
        }
        .await
        .map_err(|error| failed(name, &error))?;
        output::answer(name, tool, result, self.options.complete_results)
    }

    /// Ends every connection; a stdio server's process is killed if it does
    /// not end by itself. Later calls fail.
    pub async fn close(&self) {
        let connections = {
            let mut state = self.lock();
            state.closed = true;
            std::mem::take(&mut state.connections)
        };
        self.stop.cancel();
        let closing: Vec<_> = connections
            .into_values()
            .map(|mut connecting| {
                tokio::spawn(async move {
                    let connected = connecting.wait_for(Option::is_some).await;
                    let connection = connected.ok().and_then(|it| it.clone()?.ok());
                    if let Some(connection) = connection {
                        connection.session.close().await;
                    }
                })
            })
            .collect();
        for closing in closing {
            let _ = closing.await;
        }
    }

    fn lock(&self) -> MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(PoisonError::into_inner)
    }

    fn server(&self, name: &str) -> Result<&Server, String> {
        if self.lock().closed {
            return Err(CLOSED.to_owned());
        }
        let server = self.options.servers.iter().find(|server| server.name == name);
        server.ok_or_else(|| format!("unknown-server: {name}"))
    }

    fn allows(&self, server: &Server, tool: &str) -> bool {
        let listed = server
            .tools
            .as_ref()
            .is_none_or(|tools| tools.iter().any(|name| name == "*" || name == tool));
        listed
            && !tool_filter_names(&server.name, tool)
                .iter()
                .any(|name| self.excluded.contains(name))
    }

    /// The server's connection, shared by every caller. One that failed is
    /// forgotten, so a later call tries again.
    async fn connect(
        &self,
        server: &Server,
        cancel: &CancellationToken,
    ) -> Result<Arc<Connection>, String> {
        let mut connecting = {
            let mut state = self.lock();
            if state.closed {
                return Err(CLOSED.to_owned());
            }
            match state.connections.get(&server.name) {
                Some(connecting) if !matches!(&*connecting.borrow(), Some(Err(_))) => {
                    connecting.clone()
                }
                _ => {
                    let connecting = self.open(server);
                    state.connections.insert(server.name.clone(), connecting.clone());
                    connecting
                }
            }
        };
        let connected = tokio::select! {
            connected = connecting.wait_for(Option::is_some) => {
                connected.ok().and_then(|it| it.clone())
            }
            () = cancel.cancelled() => Some(Err(McpError::cancelled())),
        };
        let connected = connected.unwrap_or_else(|| Err(McpError::new(CLOSED)));
        connected.map_err(|error| failed(&server.name, &error))
    }

    fn open(&self, server: &Server) -> Connecting {
        let (done, connecting) = watch::channel(None);
        let (endpoint, stop) = (server.endpoint.clone(), self.stop.clone());
        let timeout = self.options.connect_timeout;
        let token_cache = self.options.token_cache.clone();
        tokio::spawn(async move {
            let connected = Session::connect(endpoint, &token_cache, timeout, &stop).await;
            let connected = match connected {
                Ok(session) if stop.is_cancelled() => {
                    session.close().await;
                    Err(McpError::new(CLOSED))
                }
                Err(_) if stop.is_cancelled() => Err(McpError::new(CLOSED)),
                Ok(session) => Ok(Arc::new(Connection { session, tools: Default::default() })),
                Err(error) => Err(error),
            };
            let _ = done.send(Some(connected));
        });
        connecting
    }

    async fn load_tools(
        &self,
        server: &Server,
        connection: &Connection,
        cancel: &CancellationToken,
    ) -> Result<Arc<Vec<Tool>>, String> {
        let mut held = connection.tools.lock().await;
        if let Some(tools) = &*held {
            return Ok(Arc::clone(tools));
        }
        let mut tools = Vec::new();
        let mut cursor: Option<String> = None;
        loop {
            let params = cursor
                .take()
                .map(|cursor| Json::Obj(vec![("cursor".to_owned(), Json::Str(cursor))]));
            let page = connection
                .session
                .request("tools/list", params.as_ref(), session::REQUEST_TIMEOUT, cancel)
                .await
                .map_err(|error| failed(&server.name, &error))?;
            let Some(listed) = page.get("tools").and_then(Json::as_array) else {
                return Err(format!("{} answered tools/list without tools", server.name));
            };
            tools.extend(listed.iter().filter_map(Tool::read));
            match page.get("nextCursor").and_then(Json::as_str) {
                Some(next) if !next.is_empty() => cursor = Some(next.to_owned()),
                _ => break,
            }
        }
        let tools = Arc::new(tools);
        *held = Some(Arc::clone(&tools));
        Ok(tools)
    }
}

impl Drop for McpScope {
    /// Sessions end with their last holder, stdio processes included.
    fn drop(&mut self) {
        self.stop.cancel();
    }
}

fn failed(server: &str, error: &McpError) -> String {
    if error.is_unauthorized() {
        return format!(
            "auth-required: {server} (no valid token in the Copilot MCP OAuth cache; scripts cannot sign in, refresh tokens, or use provider-native Entra/Teams auth)"
        );
    }
    error.text().to_owned()
}
