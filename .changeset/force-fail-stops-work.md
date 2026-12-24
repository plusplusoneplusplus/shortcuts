---
"@plusplusoneplusplus/coc": patch
"@plusplusoneplusplus/forge": patch
---

Force-failing a stuck task now stops its work, so the repository's next task starts as soon as that work has ended instead of waiting for it. If the work can't be stopped, the chat's error says that it still runs and holds the queue. Stopping a script task now ends the script and what it started.
