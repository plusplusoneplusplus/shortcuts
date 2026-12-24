---
"@plusplusoneplusplus/coc-native": minor
"@plusplusoneplusplus/coc": patch
---

The queue's SQLite persistence decisions (how queue changes are stored, the repo path table, and what a restart restores: pause states, queued items, interrupted running tasks and terminal-row cleanup) now run in coc-native (`NativeQueuePersistence`). Behaviour is unchanged.
