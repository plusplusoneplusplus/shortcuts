---
"@plusplusoneplusplus/coc": patch
"@plusplusoneplusplus/coc-native": patch
---

With `COC_STORE_OWNER_TURN_AFTER=server` (off by default; needs the `sqlite`, `queue`, `chat_delivery`, `chat_timers` and `pr_watches` owners on `server` too), coc-server does what follows a chat turn it ran, in Node's order: the automatic compaction, the messages that waited for the turn (dropping outdated PR fixes), the plan file of an Ask chat, and telling the cron or PR watch that sent the message how its turn went. Node still writes the title.
