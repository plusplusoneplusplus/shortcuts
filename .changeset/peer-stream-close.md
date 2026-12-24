---
"@plusplusoneplusplus/coc": patch
---

When a server's event channel closes, the streams it serves to other servers end at once, so they dial again within a second instead of waiting up to 15 seconds for a heartbeat that never comes. A reply queued on a restarted server no longer sat there until then.
