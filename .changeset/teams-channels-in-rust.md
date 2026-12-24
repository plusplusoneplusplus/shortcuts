---
"@plusplusoneplusplus/coc": patch
"@plusplusoneplusplus/coc-native": patch
---

coc-server answers the Teams channel calls (list teams, posts and replies, send) when `COC_STORE_OWNER_TEAMS_CHATS=server` is set, and `COC_SERVICE_OWNER_MESSAGING_SERVICE=server` on the public port. Both are off by default.
