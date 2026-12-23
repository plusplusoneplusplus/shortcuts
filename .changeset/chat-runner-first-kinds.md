---
"@plusplusoneplusplus/coc": patch
"@plusplusoneplusplus/coc-native": patch
---

With the dangerous-command check on, the first turn of a commit, note, comment or task chat now refuses a dangerous command (nobody can be asked there), unless the chat runs in Autopilot. coc-server's queue also runs those first turns itself, off by default.
