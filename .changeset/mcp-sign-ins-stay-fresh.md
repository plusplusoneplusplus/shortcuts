---
"@plusplusoneplusplus/coc-native": patch
---

With `COC_SERVER_WITHOUT_NODE=1` (off by default), coc-server refreshes Copilot's sign-ins to MCP servers before they expire, when `mcpOauth.autoRefresh.enabled` is on. A refresh that gets no answer from Microsoft now ends after 30 seconds. The repo list shows a repo's Git state right after a commit, and the language servers of a removed repo end.
