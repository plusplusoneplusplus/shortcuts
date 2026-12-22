---
"@plusplusoneplusplus/coc": patch
"@plusplusoneplusplus/coc-native": patch
---

SSH remote servers: a forward whose local port is already taken now ends instead of staying up without it, and the server kills its ssh children when it exits, so a leftover forward can no longer hold the port for the next run.
