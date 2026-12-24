---
"@plusplusoneplusplus/coc-native": minor
"@plusplusoneplusplus/coc": patch
"@plusplusoneplusplus/coc-desktop": patch
---

With `COC_STORE_OWNER_SQLITE=server` (off by default), coc-server takes the chat database over by itself at the first start: it backs it up, checks the copy, upgrades the database and makes sure no chat is lost. If that fails, CoC says why and the chats stay as they were. The desktop app says that it is updating the chats and no longer gives up while that runs.
