---
"@plusplusoneplusplus/coc-native": minor
"@plusplusoneplusplus/coc": patch
---

The queue's request checks (pause scopes, durations and deadlines, task delays, pause markers, positions, fail reasons, the type filter), its history merge and the queue router's repo id ↔ path registry now run in Rust (`queue_ops` in coc-native). Answers and error messages are unchanged.
