//! MCP server configuration files, read the way coc-agent-sdk's
//! `mcp-config-loader.ts` read them (layer 5 step 8 slice 6a).
//!
//! Two files feed a request: the global `~/.copilot/mcp-config.json`
//! (`mcpServers`, passed through with `tools` defaulting to `["*"]`) and the
//! workspace `.vscode/mcp.json` (`servers`, normalized to the SDK's shape:
//! stdio servers by `command`, `http`/`sse` servers by `url`, anything else
//! skipped). Later sources win per server name; an explicit `{}` turns every
//! server off. Values keep JavaScript `JSON.parse` semantics
//! ([`crate::transcripts::json::Json`]): key order, duplicate keys, numbers.
//!
//! [`McpConfigCache`] keeps one result per file path, as the TypeScript did,
//! until it is invalidated or a reload is forced. The caller picks the paths
//! (home directory, working directory) and does the logging.

use std::collections::HashMap;
use std::path::Path;

use crate::transcripts::json::Json;

/// Which file a config came from; the two have different shapes.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum McpSource {
    /// `~/.copilot/mcp-config.json`: `{ "mcpServers": { name: config } }`.
    Global,
    /// `.vscode/mcp.json`: `{ "servers": { name: config } }`.
    Workspace,
}

/// Ordered `name -> server config` entries.
pub type McpServers = Vec<(String, Json)>;

/// Why a workspace server entry was left out.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum SkipReason {
    /// The entry is not an object.
    NotAnObject,
    /// No `command`, and no `url` with type `http` or `sse`.
    Unsupported,
}

/// One file's servers, as `MCPConfigLoadResult`.
#[derive(Clone, Debug, PartialEq)]
pub struct McpConfigLoad {
    pub success: bool,
    pub servers: McpServers,
    pub config_path: String,
    pub file_exists: bool,
    /// `Failed to parse MCP config: …` when the file could not be read or parsed.
    pub error: Option<String>,
    /// Workspace entries left out, in file order.
    pub skipped: Vec<(String, SkipReason)>,
}

impl McpConfigLoad {
    fn missing(config_path: &str) -> Self {
        McpConfigLoad {
            success: true,
            servers: Vec::new(),
            config_path: config_path.to_owned(),
            file_exists: false,
            error: None,
            skipped: Vec::new(),
        }
    }
}

/// Parse one file's text into its servers.
pub fn parse_config(
    text: &str,
    source: McpSource,
) -> Result<(McpServers, Vec<(String, SkipReason)>), String> {
    let config: Json = serde_json::from_str(text).map_err(|error| error.to_string())?;
    Ok(match source {
        McpSource::Global => (select_global(&config)?, Vec::new()),
        McpSource::Workspace => normalize_workspace(&config),
    })
}

fn entries(value: Option<&Json>) -> Option<&[(String, Json)]> {
    match value {
        Some(Json::Obj(entries)) => Some(entries),
        _ => None,
    }
}

/// `!server.tools || server.tools.length === 0`.
fn tools_missing(server: &Json) -> bool {
    match server.get("tools") {
        None | Some(Json::Null) | Some(Json::Bool(false)) => true,
        Some(Json::Num(value)) => *value == 0.0 || value.is_nan(),
        Some(Json::Str(value)) => value.is_empty(),
        Some(Json::Arr(items)) => items.is_empty(),
        _ => false,
    }
}

fn all_tools() -> Json {
    Json::Arr(vec![Json::Str("*".to_owned())])
}

/// Global servers pass through; a missing or empty `tools` becomes `["*"]`
/// (in place when the key exists, appended otherwise, like `{ ...server, tools }`).
/// A server that is not an object failed the TypeScript load (`'command' in
/// server` throws), so it fails here too.
fn select_global(config: &Json) -> Result<McpServers, String> {
    let Some(servers) = entries(config.get("mcpServers")) else {
        return Ok(Vec::new());
    };
    servers
        .iter()
        .map(|(name, server)| {
            let server = match server {
                Json::Obj(fields) if tools_missing(server) => {
                    let mut fields = fields.clone();
                    match fields.iter_mut().find(|(key, _)| key == "tools") {
                        Some(entry) => entry.1 = all_tools(),
                        None => fields.push(("tools".to_owned(), all_tools())),
                    }
                    Json::Obj(fields)
                }
                Json::Obj(_) => server.clone(),
                // `{ ...array, tools }`: index keys, then `tools`.
                Json::Arr(items) => {
                    let mut fields: Vec<(String, Json)> = items
                        .iter()
                        .enumerate()
                        .map(|(index, item)| (index.to_string(), item.clone()))
                        .collect();
                    fields.push(("tools".to_owned(), all_tools()));
                    Json::Obj(fields)
                }
                _ => return Err(format!("server \"{name}\" is not an object")),
            };
            Ok((name.clone(), server))
        })
        .collect()
}

fn string_array(value: Option<&Json>) -> Option<Json> {
    match value {
        Some(Json::Arr(items)) if items.iter().all(|item| matches!(item, Json::Str(_))) => {
            Some(Json::Arr(items.clone()))
        }
        _ => None,
    }
}

fn string_record(value: Option<&Json>) -> Option<Json> {
    match value {
        Some(Json::Obj(fields)) if fields.iter().all(|(_, v)| matches!(v, Json::Str(_))) => {
            Some(Json::Obj(fields.clone()))
        }
        _ => None,
    }
}

fn copy_if(fields: &mut Vec<(String, Json)>, key: &str, value: Option<Json>) {
    if let Some(value) = value {
        fields.push((key.to_owned(), value));
    }
}

fn number(value: Option<&Json>) -> Option<Json> {
    value.filter(|v| matches!(v, Json::Num(_))).cloned()
}

fn boolean(value: Option<&Json>) -> Option<Json> {
    value.filter(|v| matches!(v, Json::Bool(_))).cloned()
}

/// One `.vscode/mcp.json` entry in the SDK's shape, or `None` to skip it.
pub fn normalize_workspace_server(server: &Json) -> Option<Json> {
    let kind = server.get("type").and_then(Json::as_str);
    let tools = string_array(server.get("tools")).unwrap_or_else(all_tools);
    if let Some(command) = server.get("command").and_then(Json::as_str) {
        let mut fields = vec![("command".to_owned(), Json::Str(command.to_owned()))];
        if let Some(kind @ ("local" | "stdio")) = kind {
            fields.push(("type".to_owned(), Json::Str(kind.to_owned())));
        }
        copy_if(&mut fields, "args", string_array(server.get("args")));
        copy_if(&mut fields, "env", string_record(server.get("env")));
        copy_if(
            &mut fields,
            "cwd",
            server.get("cwd").filter(|v| matches!(v, Json::Str(_))).cloned(),
        );
        fields.push(("tools".to_owned(), tools));
        copy_if(&mut fields, "timeout", number(server.get("timeout")));
        copy_if(&mut fields, "enabled", boolean(server.get("enabled")));
        return Some(Json::Obj(fields));
    }
    if let (Some(url), Some(kind @ ("http" | "sse"))) =
        (server.get("url").and_then(Json::as_str), kind)
    {
        let mut fields = vec![
            ("type".to_owned(), Json::Str(kind.to_owned())),
            ("url".to_owned(), Json::Str(url.to_owned())),
        ];
        copy_if(&mut fields, "headers", string_record(server.get("headers")));
        fields.push(("tools".to_owned(), tools));
        copy_if(&mut fields, "timeout", number(server.get("timeout")));
        copy_if(&mut fields, "enabled", boolean(server.get("enabled")));
        return Some(Json::Obj(fields));
    }
    None
}

fn normalize_workspace(config: &Json) -> (McpServers, Vec<(String, SkipReason)>) {
    let Some(servers) = entries(config.get("servers")) else {
        return (Vec::new(), Vec::new());
    };
    let mut normalized = Vec::new();
    let mut skipped = Vec::new();
    for (name, server) in servers {
        if !server.is_object() {
            skipped.push((name.clone(), SkipReason::NotAnObject));
            continue;
        }
        match normalize_workspace_server(server) {
            Some(server) => normalized.push((name.clone(), server)),
            None => skipped.push((name.clone(), SkipReason::Unsupported)),
        }
    }
    (normalized, skipped)
}

/// Read and parse one file (no cache).
pub fn load_file(path: &str, source: McpSource) -> McpConfigLoad {
    if !Path::new(path).exists() {
        return McpConfigLoad::missing(path);
    }
    let parsed = std::fs::read_to_string(path)
        .map_err(|error| error.to_string())
        .and_then(|text| parse_config(&text, source));
    match parsed {
        Ok((servers, skipped)) => McpConfigLoad {
            success: true,
            servers,
            config_path: path.to_owned(),
            file_exists: true,
            error: None,
            skipped,
        },
        Err(message) => McpConfigLoad {
            success: false,
            servers: Vec::new(),
            config_path: path.to_owned(),
            file_exists: true,
            error: Some(format!("Failed to parse MCP config: {message}")),
            skipped: Vec::new(),
        },
    }
}

/// `{ ...target, ...source }` on ordered entries.
fn spread(target: &mut McpServers, source: &[(String, Json)]) {
    for (name, server) in source {
        match target.iter_mut().find(|(key, _)| key == name) {
            Some(entry) => entry.1 = server.clone(),
            None => target.push((name.clone(), server.clone())),
        }
    }
}

/// Later layers win per name; an explicit `{}` turns every server off, an
/// absent explicit set leaves the layers alone.
pub fn merge_servers(layers: &[McpServers], explicit: Option<&McpServers>) -> McpServers {
    if explicit.is_some_and(|explicit| explicit.is_empty()) {
        return Vec::new();
    }
    let mut merged = Vec::new();
    for layer in layers {
        spread(&mut merged, layer);
    }
    if let Some(explicit) = explicit {
        spread(&mut merged, explicit);
    }
    merged
}

/// One result per config path, kept until invalidated.
#[derive(Default)]
pub struct McpConfigCache {
    entries: HashMap<String, McpConfigLoad>,
}

impl McpConfigCache {
    pub fn new() -> Self {
        Self::default()
    }

    /// The cached result, or a fresh read that is then cached. The flag is
    /// `true` when it came from the cache.
    pub fn load(
        &mut self,
        path: &str,
        source: McpSource,
        force_reload: bool,
    ) -> (McpConfigLoad, bool) {
        if !force_reload {
            if let Some(cached) = self.entries.get(path) {
                return (cached.clone(), true);
            }
        }
        let loaded = load_file(path, source);
        self.entries.insert(path.to_owned(), loaded.clone());
        (loaded, false)
    }

    pub fn cached(&self, path: &str) -> Option<&McpConfigLoad> {
        self.entries.get(path)
    }

    pub fn invalidate(&mut self, path: &str) {
        self.entries.remove(path);
    }

    pub fn clear(&mut self) {
        self.entries.clear();
    }
}

#[cfg(test)]
mod tests;
