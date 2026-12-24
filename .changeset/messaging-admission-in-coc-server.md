---
"@plusplusoneplusplus/coc-native": patch
"@plusplusoneplusplus/coc": patch
---

When coc-server answers the chat apps and owns chat delivery too (both off by default), it queues what somebody asks for in WhatsApp or a Teams channel itself: it claims a chat for its bridge, refuses one another bridge has, and queues the request after the chat's waiting messages, under the chat's lock that Node shares. Otherwise Node queues them as before.
