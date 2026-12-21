//! N-API binding for MCP server config files (`core::mcp_config`).
//!
//! coc-agent-sdk's `mcp-config-loader.ts` picks the paths and logs; reading,
//! parsing, normalizing, caching and merging happen here. Server maps cross
//! as JSON text, so the JavaScript side gets plain objects from `JSON.parse`.

use coc_native_core::mcp_config::{
    self, McpConfigCache, McpConfigLoad, McpServers, McpSource, SkipReason,
};
use coc_native_core::transcripts::json::Json;
use napi_derive::napi;

/// A workspace entry that was left out.
#[napi(object)]
pub struct McpSkippedServer {
    pub name: String,
    /// `not-an-object`, or `unsupported` (no `command`, no `http`/`sse` `url`).
    #[napi(ts_type = "'not-an-object' | 'unsupported'")]
    pub reason: String,
}

/// One file's servers (`MCPConfigLoadResult`, servers as JSON text).
#[napi(object)]
pub struct McpConfigFileLoad {
    pub success: bool,
    /// `{ name: config }` as JSON text.
    pub servers_json: String,
    pub config_path: String,
    pub file_exists: bool,
    pub error: Option<String>,
    pub skipped: Vec<McpSkippedServer>,
    /// Answered from the cache, not read now.
    pub from_cache: bool,
}

fn servers_json(servers: &McpServers) -> String {
    Json::Obj(servers.clone()).stringify()
}

fn to_js(load: &McpConfigLoad, from_cache: bool) -> McpConfigFileLoad {
    McpConfigFileLoad {
        success: load.success,
        servers_json: servers_json(&load.servers),
        config_path: load.config_path.clone(),
        file_exists: load.file_exists,
        error: load.error.clone(),
        skipped: load
            .skipped
            .iter()
            .map(|(name, reason)| McpSkippedServer {
                name: name.clone(),
                reason: match reason {
                    SkipReason::NotAnObject => "not-an-object",
                    SkipReason::Unsupported => "unsupported",
                }
                .to_owned(),
            })
            .collect(),
        from_cache,
    }
}

fn source(kind: &str) -> McpSource {
    if kind == "workspace" {
        McpSource::Workspace
    } else {
        McpSource::Global
    }
}

/// A `{ name: config }` JSON object's entries; anything else is empty.
fn layer(text: &str) -> McpServers {
    match serde_json::from_str::<Json>(text) {
        Ok(Json::Obj(entries)) => entries,
        _ => Vec::new(),
    }
}

/// Merge `{ name: config }` JSON objects, later ones winning; `explicitJson`
/// `{}` turns every server off. Returns JSON text.
#[napi]
pub fn merge_mcp_servers(layers_json: Vec<String>, explicit_json: Option<String>) -> String {
    let layers: Vec<McpServers> = layers_json.iter().map(|text| layer(text)).collect();
    let explicit = explicit_json.as_deref().map(layer);
    servers_json(&mcp_config::merge_servers(&layers, explicit.as_ref()))
}

/// One result per config file path, kept until invalidated.
#[napi]
pub struct NativeMcpConfigCache {
    inner: McpConfigCache,
}

#[napi]
impl NativeMcpConfigCache {
    #[napi(constructor)]
    #[allow(clippy::new_without_default)]
    pub fn new() -> Self {
        Self { inner: McpConfigCache::new() }
    }

    /// The cached result for `path`, or a fresh read (then cached).
    #[napi]
    pub fn load(
        &mut self,
        path: String,
        #[napi(ts_arg_type = "'global' | 'workspace'")] kind: String,
        force_reload: bool,
    ) -> McpConfigFileLoad {
        let (load, from_cache) = self.inner.load(&path, source(&kind), force_reload);
        to_js(&load, from_cache)
    }

    /// The cached result, without reading.
    #[napi]
    pub fn cached(&self, path: String) -> Option<McpConfigFileLoad> {
        self.inner.cached(&path).map(|load| to_js(load, true))
    }

    #[napi]
    pub fn invalidate(&mut self, path: String) {
        self.inner.invalidate(&path);
    }

    #[napi]
    pub fn clear(&mut self) {
        self.inner.clear();
    }
}
