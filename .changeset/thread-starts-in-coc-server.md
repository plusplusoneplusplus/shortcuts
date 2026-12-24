---
"@plusplusoneplusplus/coc-native": minor
"@plusplusoneplusplus/coc-desktop": minor
"@plusplusoneplusplus/coc": minor
---

`coc-server` can start a project's sandbox threads itself, here and on other CoC servers, and make the sandboxes other servers ask for. It does so once it owns the sandboxes, the queue, the remote servers and the peer channel, which it does not by default.
