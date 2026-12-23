---
"@plusplusoneplusplus/coc": patch
"@plusplusoneplusplus/coc-native": patch
---

coc-server can prepare and run a Claude chat turn for its own queue without Node preparing it: how the Claude Code CLI is started, messages sent into the turn, Stop, background tasks, the dangerous-command guard and the tool inventory (`ClaudeTurns::provider`). Nothing uses it yet.
