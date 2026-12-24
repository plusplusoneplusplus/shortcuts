---
"@plusplusoneplusplus/coc-native": minor
"@plusplusoneplusplus/coc": minor
---

`coc admin move-db` moves the chats to a Postgres database on any server, and `--back` moves them back into `processes.db`. Every copied row is compared with the original before CoC uses the copy. It needs a CoC that runs without Node (`COC_SERVER_WITHOUT_NODE=1`); SQLite stays the default.
