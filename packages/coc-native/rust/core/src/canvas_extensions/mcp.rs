//! `mcp-server-list.ts`'s answer to `session.mcp.list`: names, status and
//! source of the owner workspace's resolved MCP servers. CoC holds no live
//! MCP connections for a conversation, so an enabled server is `pending`.

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct McpServerStatus {
    pub name: String,
    pub status: &'static str,
    pub source: &'static str,
}

/// `servers` are the resolution's `(name, definition source)` pairs in its
/// order; `enabled` the workspace's `enabledMcpServers` (`None` = all).
pub fn canvas_mcp_servers(
    servers: &[(String, String)],
    enabled: Option<&[String]>,
) -> Vec<McpServerStatus> {
    servers
        .iter()
        .map(|(name, source)| McpServerStatus {
            name: name.clone(),
            status: if enabled.is_none_or(|list| list.contains(name)) {
                "pending"
            } else {
                "disabled"
            },
            source: if source == "global" { "user" } else { "workspace" },
        })
        .collect()
}
