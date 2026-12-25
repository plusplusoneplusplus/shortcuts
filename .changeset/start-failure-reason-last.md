---
"@plusplusoneplusplus/coc-native": patch
---

When coc-server can't start, "CoC can't start: …" is now always the last line it prints: background tasks that were still starting (chat timers, pull request watches, schedules, messaging, dreams, chat delivery and the startup retries) say nothing after it.
