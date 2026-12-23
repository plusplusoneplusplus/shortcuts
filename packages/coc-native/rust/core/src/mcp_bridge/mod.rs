//! CoC's LLM-tool bridge: the loopback MCP server agents reach CoC's own tools
//! through (`ask_user`, canvases, `send_message`, ...).
//!
//! Each turn registers its tool runtime and gets a random bearer token. A
//! provider's MCP client then talks to `http://127.0.0.1:<port>/mcp` with that
//! token (Streamable HTTP, stateless), or a stdio bridge child proxies to
//! `/list` and `/call`. The runtime itself stays in JavaScript: the server asks
//! it through a [`ToolHost`] callback.
//!
//! - [`protocol`]: the JSON-RPC handler (initialize, ping, tools/list,
//!   tools/call).
//! - [`server`]: the HTTP server, token registry and lifecycle (started by the
//!   first registration, stopped when the last one goes away).
//! - [`stdio`]: the bridge child, for providers without HTTP MCP support.

pub mod protocol;
pub mod server;
pub mod stdio;

use std::future::Future;
use std::pin::Pin;
use std::sync::Arc;

use serde_json::Value;

pub use server::{BridgeRegistration, McpBridge, MCP_HEARTBEAT_MS};

/// What the server asks a registered tool runtime.
#[derive(Debug, Clone, PartialEq)]
pub enum HostRequest {
    /// `{ "tools": [...] }` back.
    List,
    /// A `CallToolResult` (or any value, normalized) back.
    Call { name: String, arguments: Value },
}

impl HostRequest {
    /// The JSON the JavaScript host receives.
    pub fn to_json(&self) -> Value {
        match self {
            HostRequest::List => serde_json::json!({ "op": "list" }),
            HostRequest::Call { name, arguments } => {
                serde_json::json!({ "op": "call", "name": name, "arguments": arguments })
            }
        }
    }
}

pub type HostFuture = Pin<Box<dyn Future<Output = Result<Value, String>> + Send>>;

/// A registered turn's tool runtime.
pub type ToolHost = Arc<dyn Fn(HostRequest) -> HostFuture + Send + Sync>;
