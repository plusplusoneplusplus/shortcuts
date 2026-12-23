---
"@plusplusoneplusplus/coc-native": patch
"@plusplusoneplusplus/forge": patch
---

A process that shares a database asks for a held write lock again every millisecond instead of every 100, so another process that writes many times in a row can no longer keep it out until its write fails with "database is locked". Clearing many chats is now many short writes, not one that can hold the database for longer than another process waits.
