---
"@plusplusoneplusplus/coc": patch
"@plusplusoneplusplus/coc-native": patch
"@plusplusoneplusplus/coc-api": patch
---

Calls between CoC servers now name the server they are for. If a different server answers at that address, it refuses the call and applies none of it, so its events wait for the right server. Calls from servers on an older CoC, which name no one, are still accepted, so either computer can be updated first.
