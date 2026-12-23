---
"@plusplusoneplusplus/coc-native": patch
"@plusplusoneplusplus/coc": patch
---

Database transactions that may write take SQLite's write lock at their start and wait for another process that holds it, instead of failing when that process wrote first. Updates to chats, comments, triggers, schedule run history and chat folders read and write in one step, so two processes cannot lose each other's changes.
