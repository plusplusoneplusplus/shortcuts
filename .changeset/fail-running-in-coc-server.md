---
"@plusplusoneplusplus/coc-native": patch
"@plusplusoneplusplus/coc": patch
---

coc-server answers `UpdateQueue` with `fail_running` too when it owns the task queues and ChatService. Off by default.
