---
"@plusplusoneplusplus/coc-native": patch
---

With `COC_SERVER_WITHOUT_NODE=1` (off by default), new chats and terminals get their agent by the Auto provider routing rules without a Node server, and a call about a chat that does not exist says "not found".
