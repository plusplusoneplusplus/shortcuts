---
"@plusplusoneplusplus/coc": patch
---

A project thread that finishes several runs before its project's server hears of them (the connection was down, or a server restarted) now hands back the result of each run, in order and once. Before, only the last one arrived. Servers that host threads need this version too.
