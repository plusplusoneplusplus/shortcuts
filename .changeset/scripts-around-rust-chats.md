---
"@plusplusoneplusplus/coc": patch
"@plusplusoneplusplus/coc-native": patch
---

With the task queue in coc-server (off by default), script tasks run there, and so do the scripts and skills before and after a chat whose turn it runs. Stopping a task also ends its script, with everything the script started.
