---
"@plusplusoneplusplus/coc": patch
"@plusplusoneplusplus/coc-native": patch
---

Started without a Node server (`COC_SERVER_WITHOUT_NODE=1`, off by default), coc-server starts WhatsApp, the Teams channel, the Teams chats and the Slack and Telegram accounts itself, and asks a chat's questions in the chat app it came from. Your own `@coc` commands and Robot reactions in Teams, and `/compact` from a chat app, still fail with an error that says so.
