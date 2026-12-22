---
"@plusplusoneplusplus/coc-native": minor
"@plusplusoneplusplus/forge": major
"@plusplusoneplusplus/coc": patch
---

The process store keeps each tool call's args and result once per turn in Rust: turn inserts pack the `tool_calls` and `timeline` columns and every turn read resolves them, so stored chats read back unchanged. `processResultText` moves to coc-native, and the stored tool output compaction runs in native batches. forge drops `processResultText`, `projectRelayRequest` and `HistoryAwareProcessMap`.
