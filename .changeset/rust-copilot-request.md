---
"@plusplusoneplusplus/coc-native": patch
"@plusplusoneplusplus/coc-agent-sdk": patch
---

Copilot requests now take their setup decisions from Rust: directory access and the read-only sandbox, plugin isolation, MCP server choice, permission routing, the MCP OAuth probe, streaming, the fallback to Auto when a default model is unavailable, and how an empty reply ends. Behaviour is unchanged.
