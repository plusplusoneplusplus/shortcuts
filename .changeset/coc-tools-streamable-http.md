---
"@plusplusoneplusplus/coc-agent-sdk": minor
---

The CoC LLM-tools bridge now serves MCP Streamable HTTP at `/mcp`, and Copilot, Claude, Codex and HTTP-capable ACP agents connect to it directly instead of spawning the stdio bridge child each turn. Long-blocking tool calls are kept alive with SSE keep-alives, and Claude's CoC tool calls get the same long timeout as the other providers instead of Claude Code's 60-second default. ACP agents without HTTP MCP support still use the stdio bridge.
