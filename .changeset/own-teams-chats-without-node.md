---
"@plusplusoneplusplus/coc": patch
"@plusplusoneplusplus/coc-native": patch
---

coc-server queues your own `@coc` commands and Robot reactions in Teams itself when it has the messaging and the chats' messages (`COC_STORE_OWNER_MESSAGING=server` and `COC_STORE_OWNER_CHAT_DELIVERY=server`, off by default), so they also work without a Node server, as does `/compact` from a chat app.
