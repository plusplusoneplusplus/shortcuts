---
"@plusplusoneplusplus/coc-native": patch
"@plusplusoneplusplus/coc": patch
---

`coc-server` can answer the dashboard's chat reads (a chat's whole record, a repo's chats and pinned chats, and the index of every workspace) from the shared chat database when it owns the service and the database. By default Node still answers.
