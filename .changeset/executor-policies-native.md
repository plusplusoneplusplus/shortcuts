---
"@plusplusoneplusplus/coc-native": minor
"@plusplusoneplusplus/coc": patch
---

The chat executors' tool-call ledger, chat image policy, reasoning-effort policy and the LLM tool approval gate's fixed rules now run in Rust. A project chat on Claude no longer restarts its Claude process after its first turn: the first turn now sends the same auto-compact setting as later turns.
