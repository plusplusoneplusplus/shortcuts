---
"@plusplusoneplusplus/coc-native": patch
"@plusplusoneplusplus/coc-agent-sdk": patch
---

The warm client registry (Copilot and Codex clients kept alive between turns) now keeps its bookkeeping in Rust: refcounts, idle deadlines, pins and status changes. One idle timer replaces one per key, and a provider start that throws right away no longer leaves its chat marked active.
