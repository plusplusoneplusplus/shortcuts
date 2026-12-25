//! The MCP connections of `run_tool_script`
//! (`COC_STORE_OWNER_MCP_CLIENT=server`): `coc_native_core::mcp_client` for
//! Node, one [`McpScope`] per chat turn or script run.
//!
//! Node decides which servers and tools a script may use when it opens the
//! scope. Scripts that run here use the scope directly (`agent_tools/scripts.rs`).
//! An access token never crosses the channel: this
//! process reads the Copilot CLI's cache itself. Node's side is coc's
//! `server/llm-tools/front-mcp-scope.ts`.
//!
//! Operations, on the internal channel as `store/mcp_client/<op>`, all
//! streamed. JSON whose key order matters travels as text.
//!
//! - `open` [`Open`]: a scope. Lines: `{"kind":"started"}` once the others may
//!   name it, and `{"kind":"ping"}` every [`HEARTBEAT`]. The scope's servers
//!   end when Node ends the stream.
//! - `list` `{scope, server}`: one line, `{"text": <tools>}` or `{"error"}`.
//! - `call` `{scope, server, tool, args}`: one line, `{"text"}` or `{"error"}`.
//!   Node ends either stream to cancel the request.
//! - `close` `{scope}`: one line once the scope's servers have ended.

use std::collections::HashMap;
use std::future::Future;
use std::path::PathBuf;
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::time::Duration;

use coc_base::store_owner::StoreId;
use coc_base::CancellationToken;
use coc_native_core::mcp_client::{Endpoint, McpScope, ScopeOptions, Server};
use coc_native_core::ralph::json::Js;
use coc_native_core::transcripts::json::Json;
use serde::de::DeserializeOwned;
use serde::Deserialize;
use serde_json::{json, Value};
use tokio::sync::mpsc;

use crate::internal::{ChannelError, ErrorCode, Lines, Registry};

/// How often an open scope's stream gets a line, so a Node that went away is
/// noticed.
const HEARTBEAT: Duration = Duration::from_secs(10);
pub(crate) const CLOSED: &str = "MCP scope is closed";

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Open {
    scope: String,
    servers: Vec<ServerConfig>,
    excluded: Vec<String>,
    connect_timeout_ms: u64,
    token_cache: PathBuf,
    complete_results: bool,
}

#[derive(Deserialize)]
struct ServerConfig {
    name: String,
    tools: Option<Vec<String>>,
    #[serde(flatten)]
    endpoint: EndpointConfig,
}

#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "lowercase")]
enum EndpointConfig {
    Stdio {
        command: String,
        #[serde(default)]
        args: Vec<String>,
        #[serde(default)]
        env: HashMap<String, String>,
        cwd: Option<String>,
    },
    Http {
        url: String,
        #[serde(default)]
        headers: HashMap<String, String>,
    },
    Sse {
        url: String,
        #[serde(default)]
        headers: HashMap<String, String>,
    },
}

impl From<ServerConfig> for Server {
    fn from(config: ServerConfig) -> Self {
        let endpoint = match config.endpoint {
            EndpointConfig::Stdio { command, args, env, cwd } => {
                Endpoint::Stdio { command, args, env: env.into_iter().collect(), cwd }
            }
            EndpointConfig::Http { url, headers } => {
                Endpoint::Http { url, headers: headers.into_iter().collect() }
            }
            EndpointConfig::Sse { url, headers } => {
                Endpoint::Sse { url, headers: headers.into_iter().collect() }
            }
        };
        Server { name: config.name, endpoint, tools: config.tools }
    }
}

/// The servers of a chat's MCP settings that are on. One that can't be read is
/// left out.
pub(crate) fn servers_of(settings: &Js) -> Vec<Server> {
    let servers = settings.js_entries().into_iter();
    let on = servers.filter(|(_, server)| server.prop("enabled") != Js::Bool(false));
    on.filter_map(|(name, server)| {
        let kind = match server.prop("type") {
            _ if server.get("command").is_some() => "stdio",
            kind if kind == Js::str("sse") => "sse",
            _ => "http",
        };
        let config = server.spread(vec![("name", Js::str(name)), ("type", Js::str(kind))]);
        let config = serde_json::from_str::<ServerConfig>(&config.stringify()?);
        config
            .map(Server::from)
            // The error could quote the settings, which may hold a token.
            .map_err(|_| {
                eprintln!("[coc-server] the settings of the MCP server {name} can't be read")
            })
            .ok()
    })
    .collect()
}

#[derive(Deserialize)]
struct List {
    scope: String,
    server: String,
}

#[derive(Deserialize)]
struct Call {
    scope: String,
    server: String,
    tool: String,
    /// A JSON object as text.
    args: String,
}

#[derive(Deserialize)]
struct Close {
    scope: String,
}

fn invalid(message: impl Into<String>) -> ChannelError {
    ChannelError::new(ErrorCode::InvalidArgument, message)
}

fn read<T: DeserializeOwned>(body: Value) -> Result<T, ChannelError> {
    serde_json::from_value(body).map_err(|error| invalid(error.to_string()))
}

/// Answers with what `work` returns, unless Node ends the stream first, which
/// cancels the token.
fn answer<F>(work: impl FnOnce(CancellationToken) -> F) -> Lines
where
    F: Future<Output = Result<String, String>> + Send + 'static,
{
    let (lines, answer) = mpsc::channel(1);
    let cancel = CancellationToken::new();
    let work = work(cancel.clone());
    tokio::spawn(async move {
        tokio::pin!(work);
        let result = tokio::select! {
            result = &mut work => result,
            () = lines.closed() => {
                cancel.cancel();
                work.await
            }
        };
        let line = match result {
            Ok(text) => json!({ "text": text }),
            Err(error) => json!({ "error": error }),
        };
        let _ = lines.send(line).await;
    });
    answer
}

/// The open scopes, by Node's scope id.
#[derive(Clone, Default)]
pub struct McpClients(Arc<Mutex<HashMap<String, Arc<McpScope>>>>);

impl McpClients {
    fn lock(&self) -> MutexGuard<'_, HashMap<String, Arc<McpScope>>> {
        self.0.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// An open scope.
    pub(crate) fn get(&self, id: &str) -> Option<Arc<McpScope>> {
        self.lock().get(id).cloned()
    }

    fn scope(&self, id: &str) -> Result<Arc<McpScope>, ChannelError> {
        self.get(id).ok_or_else(|| invalid(CLOSED))
    }

    /// Serve Node's calls.
    pub fn register(&self, registry: &mut Registry) {
        let store = StoreId::McpClient.as_str();
        let clients = self.clone();
        registry.register_stream(store, "open", move |body| {
            let clients = clients.clone();
            async move { clients.open(body) }
        });
        let clients = self.clone();
        registry.register_stream(store, "list", move |body| {
            let clients = clients.clone();
            async move {
                let List { scope, server } = read(body)?;
                let scope = clients.scope(&scope)?;
                Ok(answer(|cancel| async move {
                    let tools = scope.list_tools(&server, &cancel).await?;
                    Ok(Json::Arr(tools.iter().map(|tool| tool.to_json()).collect()).stringify())
                }))
            }
        });
        let clients = self.clone();
        registry.register_stream(store, "call", move |body| {
            let clients = clients.clone();
            async move {
                let Call { scope, server, tool, args } = read(body)?;
                let scope = clients.scope(&scope)?;
                let args = Json::parse(&args).ok_or_else(|| invalid("args is not JSON"))?;
                Ok(answer(|cancel| async move {
                    scope.call_tool(&server, &tool, Some(args), &cancel).await
                }))
            }
        });
        let clients = self.clone();
        registry.register_stream(store, "close", move |body| {
            let clients = clients.clone();
            async move {
                let Close { scope } = read(body)?;
                let scope = clients.lock().remove(&scope);
                Ok(answer(|_| async move {
                    if let Some(scope) = scope {
                        scope.close().await;
                    }
                    Ok(String::new())
                }))
            }
        });
    }

    /// Opens a scope for as long as the answer is held.
    pub fn open(&self, body: Value) -> Result<Lines, ChannelError> {
        let open: Open = read(body)?;
        let id = open.scope;
        let scope = Arc::new(McpScope::new(ScopeOptions {
            servers: open.servers.into_iter().map(Server::from).collect(),
            excluded: open.excluded,
            connect_timeout: Duration::from_millis(open.connect_timeout_ms),
            token_cache: open.token_cache,
            complete_results: open.complete_results,
        }));
        {
            let mut scopes = self.lock();
            if id.is_empty() || scopes.contains_key(&id) {
                return Err(invalid(format!("`{id}` is empty or names an open scope")));
            }
            scopes.insert(id, Arc::clone(&scope));
        }
        let (lines, answer) = mpsc::channel(16);
        let _ = lines.try_send(json!({ "kind": "started" }));
        let clients = self.clone();
        tokio::spawn(async move {
            let mut heartbeat = tokio::time::interval(HEARTBEAT);
            loop {
                tokio::select! {
                    () = lines.closed() => break,
                    _ = heartbeat.tick() => { let _ = lines.try_send(json!({ "kind": "ping" })); }
                }
            }
            // `close` may have ended this scope, and its name may be in use again.
            clients.lock().retain(|_, held| !Arc::ptr_eq(held, &scope));
            scope.close().await;
        });
        Ok(answer)
    }

    /// Keeps a scope of this process until [`Self::end`].
    pub(crate) fn hold(&self, id: &str, scope: McpScope) {
        self.lock().insert(id.to_owned(), Arc::new(scope));
    }

    /// Ends the servers of a scope, if it is open.
    pub(crate) async fn end(&self, id: &str) {
        let scope = self.lock().remove(id);
        if let Some(scope) = scope {
            scope.close().await;
        }
    }

    /// Ends every scope's servers.
    pub async fn stop(&self) {
        let scopes: Vec<_> = self.lock().drain().map(|(_, scope)| scope).collect();
        let closing: Vec<_> = scopes
            .into_iter()
            .map(|scope| tokio::spawn(async move { scope.close().await }))
            .collect();
        for closing in closing {
            let _ = closing.await;
        }
    }
}
