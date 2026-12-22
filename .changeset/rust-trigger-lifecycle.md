---
"@plusplusoneplusplus/coc-native": minor
"@plusplusoneplusplus/coc": patch
---

PR watch triggers decide their lifecycle in Rust: the trigger manager's tick gates and route, PR writer admission and the conflict repair budget across monitors, repair receipt delivery and backoff, completion, outdated-request release, terminal stops, sibling rechecks after a merge, the pause/resume/stop/delete changes, the action executor's route, create-request validation and defaults, reuse of a chat's monitor, and the PR auto-repair ledger now run in coc-native. Behaviour and the persisted trigger JSON are unchanged.
