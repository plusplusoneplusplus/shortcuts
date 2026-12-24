---
"@plusplusoneplusplus/coc": patch
"@plusplusoneplusplus/coc-native": patch
---

With `COC_SERVICE_OWNER_SERVER_SERVICE=server` (off by default), coc-server answers RestartServer: it asks the serve loop to build first, or has the Node server end with the restart code. While it also owns the chat database, the settings and the schedules, it answers WipeData too.
