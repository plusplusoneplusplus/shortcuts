---
"@plusplusoneplusplus/coc": patch
"@plusplusoneplusplus/coc-dashboard": patch
---

When a reply is finished but a background task still runs, Stop no longer cuts the answer down to its first chunk. Messages queued during that time are retried while the chat is idle, and a refused try is logged as a warning with its reason.
