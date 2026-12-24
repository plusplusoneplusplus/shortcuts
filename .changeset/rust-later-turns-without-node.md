---
"@plusplusoneplusplus/coc": patch
"@plusplusoneplusplus/coc-native": patch
---

Without a Node server (`COC_SERVER_WITHOUT_NODE=1`, off by default), coc-server runs the later messages of a chat too: those of the user, of a cron or a watch, those that waited for the turn before, and the answers to a chat's questions.
