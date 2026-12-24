---
"@plusplusoneplusplus/coc-native": patch
---

Without Node, coc-server now queues a schedule run that continues its chat as that chat's next message, instead of refusing it. coc-server runs a chat's later turns itself now.
