---
"@plusplusoneplusplus/coc": patch
"@plusplusoneplusplus/coc-dashboard": patch
---

When a reply is finished but a background task still runs, Stop no longer cuts the answer down to its first chunk. The server now saves the whole reply when the agent goes idle, and the page never replaces a longer copy of a reply with a shorter start of it. A message queued during the reply is now delivered when the agent goes idle, and the server asks again if the first try is refused, only while the same turn is still idle. Each refused try logs its reason.
