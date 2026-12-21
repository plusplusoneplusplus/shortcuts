---
"@plusplusoneplusplus/coc-native": patch
"@plusplusoneplusplus/coc-agent-sdk": patch
---

MCP server config files (`~/.copilot/mcp-config.json` and a workspace's `.vscode/mcp.json`) are now read, normalized, cached and merged in Rust. Behaviour is unchanged; a parse error's text after "Failed to parse MCP config:" now comes from the Rust parser.
