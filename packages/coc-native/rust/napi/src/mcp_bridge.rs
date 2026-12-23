//! N-API bindings for CoC's LLM-tool bridge (`coc_native_core::mcp_bridge`).
//!
//! [`NativeCocToolBridge`] owns one loopback MCP server. `register(host)`
//! takes the turn's tool runtime as one JavaScript function, JSON text in
//! (`{"op":"list"}` or `{"op":"call","name","arguments"}`) and a promise of
//! JSON text out, and resolves the token and URLs for the provider's MCP
//! config. The TypeScript wrapper is `src/coc-tool-bridge.ts`.

use std::sync::Arc;
use std::time::Duration;

use coc_native_core::mcp_bridge::{stdio, HostRequest, McpBridge, ToolHost, MCP_HEARTBEAT_MS};
use napi::bindgen_prelude::{Env, Function, Promise, PromiseRaw, Result};
use napi::{Error, Status};
use napi_derive::napi;

/// A registration: send `token` as a bearer header to `mcpUrl` (HTTP MCP) or
/// give `endpoint` and `token` to the stdio bridge child.
#[napi(object)]
pub struct NativeCocToolBridgeRegistration {
    pub token: String,
    pub endpoint: String,
    pub mcp_url: String,
}

#[napi]
pub struct NativeCocToolBridge {
    bridge: McpBridge,
}

#[napi]
impl NativeCocToolBridge {
    /// `heartbeatMs`: SSE keep-alive interval while a tool call is pending
    /// (default 15 s).
    #[napi(constructor)]
    pub fn new(heartbeat_ms: Option<u32>) -> Self {
        let heartbeat = heartbeat_ms.map_or(MCP_HEARTBEAT_MS, u64::from);
        Self { bridge: McpBridge::new(Duration::from_millis(heartbeat.max(1))) }
    }

    /// Number of registered runtimes.
    #[napi(getter)]
    pub fn active_count(&self) -> u32 {
        u32::try_from(self.bridge.active_count()).unwrap_or(u32::MAX)
    }

    /// `http://127.0.0.1:<port>` while the server is listening.
    #[napi(getter)]
    pub fn endpoint(&self) -> Option<String> {
        self.bridge.endpoint()
    }

    /// Register a turn's tool runtime, starting the server if needed.
    #[napi(ts_args_type = "host: (request: string) => Promise<string>")]
    pub fn register<'env>(
        &self,
        env: &'env Env,
        host: Function<'_, String, Promise<String>>,
    ) -> Result<PromiseRaw<'env, NativeCocToolBridgeRegistration>> {
        let tsfn =
            Arc::new(host.build_threadsafe_function::<String>().callee_handled::<false>().build()?);
        let host: ToolHost = Arc::new(move |request: HostRequest| {
            let tsfn = tsfn.clone();
            Box::pin(async move {
                let promise = tsfn
                    .call_async(request.to_json().to_string())
                    .await
                    .map_err(|e| e.reason.to_string())?;
                let text = promise.await.map_err(|e| e.reason.to_string())?;
                serde_json::from_str(&text).map_err(|e| e.to_string())
            })
        });
        let bridge = self.bridge.clone();
        env.spawn_future(async move {
            let registration = bridge.register(host).map_err(|e| {
                Error::new(Status::GenericFailure, format!("CoC tool bridge failed to start: {e}"))
            })?;
            Ok(NativeCocToolBridgeRegistration {
                token: registration.token,
                endpoint: registration.endpoint,
                mcp_url: registration.mcp_url,
            })
        })
    }

    /// Remove a registration; the last one stops the server. False when the
    /// token was not registered.
    #[napi]
    pub fn unregister(&self, token: String) -> bool {
        self.bridge.unregister(&token)
    }

    /// Drop every registration and stop the server.
    #[napi]
    pub fn close_all(&self) {
        self.bridge.close_all();
    }
}

/// Runs this process as the stdio bridge child: MCP on stdin and stdout, tools
/// on the CoC server at `endpoint`. Resolves once stdin ended and every
/// message is answered.
#[napi(ts_return_type = "Promise<void>")]
pub fn run_coc_tool_stdio_bridge<'env>(
    env: &'env Env,
    endpoint: String,
    token: String,
) -> Result<PromiseRaw<'env, ()>> {
    env.spawn_future(async move {
        let input = std::io::BufReader::new(std::io::stdin());
        stdio::run(&endpoint, &token, input, std::io::stdout(), |message| {
            eprintln!("[coc-llm-tools] {message}");
        })
        .await;
        Ok(())
    })
}
