---
"@plusplusoneplusplus/coc": patch
"@plusplusoneplusplus/coc-native": patch
---

A thread started on another server while that server is down now waits and starts once it is back, instead of being refused with "has not identified itself", also after this server restarts. If a different CoC server answers at that address meanwhile, the thread fails with a clear error instead of starting there.
