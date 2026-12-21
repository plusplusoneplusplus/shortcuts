---
"@plusplusoneplusplus/coc-native": patch
"@plusplusoneplusplus/coc-agent-sdk": patch
---

Claude rewind/fork records, plan-usage quota windows and context-usage snapshots are decided in Rust (coc-native `ClaudeForkStore` and the Claude quota functions); coc-agent-sdk's `claude-cli/fork.ts` and its TypeScript quota mapping are gone.
