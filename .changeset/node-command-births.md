---
"@plusplusoneplusplus/coc-native": patch
"@plusplusoneplusplus/coc": patch
---

Stopping a command that a chat left running no longer fails on a busy Windows PC: the Node server reads when the command's processes started the way coc-server does (from the processes themselves), instead of asking PowerShell with a 5 second limit.
