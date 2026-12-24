---
"@plusplusoneplusplus/coc": patch
"@plusplusoneplusplus/coc-native": patch
---

coc-server can own the Teams channel connection: its settings, reading and sending, and the history of attempts to connect. Off by default (`COC_STORE_OWNER_TEAMS_CONNECTION=server`, with `COC_STORE_OWNER_SQLITE=server`).
