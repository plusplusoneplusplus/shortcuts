---
"@plusplusoneplusplus/coc-agent-sdk": minor
---

Copilot now receives CoC's own LLM tools through the `coc_llm_tools` MCP bridge, like Claude, Codex, OpenCode and ACP agents, instead of as native SDK tools. Tool events and the tool inventory keep reporting bare CoC tool names, bridged CoC tools run without a permission prompt as before, and `captureCopilotToolInventory` no longer takes the tool bundle.
