---
"@plusplusoneplusplus/coc-agent-sdk": patch
---

A Copilot chat's Tools list no longer shows "Inventory unavailable" when an MCP server takes more than five seconds to start, which usually happened on the first turns of a chat. The inventory now waits as long as the Copilot runtime itself waits for MCP servers (60 s), so it adds no delay to the turn.
