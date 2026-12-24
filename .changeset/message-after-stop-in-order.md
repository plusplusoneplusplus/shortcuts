---
"@plusplusoneplusplus/coc": patch
"@plusplusoneplusplus/coc-native": patch
---

With coc-server running the chats' turns (off by default), a message sent right after Stop comes after the stopped reply in the chat. A stopped Claude reply was stored only once all its processes had ended, about 3 seconds later.
