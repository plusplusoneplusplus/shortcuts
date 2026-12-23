---
"@plusplusoneplusplus/coc": minor
"@plusplusoneplusplus/coc-api": minor
"@plusplusoneplusplus/coc-native": minor
---

A message to a project on another server, and its reply, now travel over the servers' event channel and survive a dropped connection or a restart. Both servers must be updated: an older one answers with an error that says so. The old delegation calls are removed.
