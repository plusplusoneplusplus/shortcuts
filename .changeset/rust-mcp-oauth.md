---
"@plusplusoneplusplus/coc-native": minor
"@plusplusoneplusplus/coc": patch
---

Port MCP OAuth flow logic to Rust in `coc-native`, including pending OAuth state, Copilot cache maintenance and refresh scope handling. Delete `@plusplusoneplusplus/coc-mcp-oauth`; CoC now uses the native package API.
