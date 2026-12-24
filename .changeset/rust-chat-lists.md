---
"@plusplusoneplusplus/coc-native": patch
"@plusplusoneplusplus/coc": patch
---

`coc-server` can answer one chat (`ChatService.GetChat`) and the project and global chat lists (`ListChats`) from the shared chat database when it owns the service and the database. By default Node still answers.
