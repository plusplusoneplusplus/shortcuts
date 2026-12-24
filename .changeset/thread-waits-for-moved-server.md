---
"@plusplusoneplusplus/coc": patch
"@plusplusoneplusplus/coc-native": patch
---

A thread waiting for a server that is off no longer fails when that server gets a new address: it waits until the server has identified itself again.
