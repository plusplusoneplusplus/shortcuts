---
"@plusplusoneplusplus/coc": patch
"@plusplusoneplusplus/coc-native": patch
---

With `COC_SERVER_WITHOUT_NODE=1` (off by default), coc-server serves CoC's own MCP server at `/mcp` itself, `coc serve --mcp` included. Threads in sandboxes are refused with a clear error. Another CoC server may search chats over the event channel.
