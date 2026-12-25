---
"@plusplusoneplusplus/coc-native": patch
---

With `COC_SERVER_WITHOUT_NODE=1` (off by default), coc-server shows the state of MCP servers, connects to them to list their tools, and signs in to them itself. A chat whose MCP server wants a sign-in offers it, and sends the message again afterwards.
