---
"@plusplusoneplusplus/coc-native": patch
---

Started without a Node server (`COC_SERVER_WITHOUT_NODE=1`, off by default), coc-server also settles the chats that a restart cut off: a reply that was being written is kept as far as it got, a chat whose task waits again goes on with it, and any other is told to continue seconds later, unless `chat.restartAutoResume` or crons are off.
