# MCP

## Servers that chats use

A workspace's servers merge in this order, last wins: global `~/.copilot/mcp-config.json`, the repo's `.vscode/mcp.json`, then explicit request options. `workspaces/workspace-mcp-resolver.ts` (the merge itself is coc-native's `project_activity/mcp.rs`) is the single resolver for settings, discovery, chats and scripts.

- Each workspace has an allow-list for servers and tools. It stores names only and is applied again at run time.
- A project merges global servers, its members' allowed servers, then its own file. Stdio servers from a member run in that member's folder.
- An unreadable project resolves to no servers rather than an unfiltered set.
- Enabled plugins can add servers.

`ExtensionService` exposes listing, policy, install and removal. An edit refuses a config file that is not valid JSON instead of saving over it. Lists never return secrets (environment values, headers, full arguments); detail returns key names only.

## Sign-in

MCP OAuth is opt-in (`mcpOauth.enabled`, restart required). When a server asks for authorization, the chat and the settings page show a sign-in prompt. Optional background refresh (`mcpOauth.autoRefresh.enabled`) renews Copilot-cached Entra tokens. A cached entry is deleted only after a definite rejection.

Copilot, Claude and Codex each keep their own token store; `coc-native` reads them. Teams uses CoC's own sign-in, shared by messaging and the Teams MCP server.

## CoC as an MCP server

`/mcp` lets outside agents list projects and chats, read transcripts, and start or continue threads. Registered remote servers are reachable one level deep.
