---
"@plusplusoneplusplus/coc": patch
"@plusplusoneplusplus/coc-native": patch
---

A script that is stopped is never reported as a success (on Windows its shell could end with code 0). With coc-server running the chats' turns (off by default), a turn goes on when a part of its streaming reply can't be stored for a while, as when another process holds the database; it is stored a little later.
