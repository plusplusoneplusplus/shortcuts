---
"@plusplusoneplusplus/coc-native": patch
---

With `coc-server` owning the timers, the timers that agents set with their own tools (repeating messages, wake-ups and the watch on a new pull request) are set there too. Off by default.
