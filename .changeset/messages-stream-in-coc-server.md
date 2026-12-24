---
"@plusplusoneplusplus/coc-native": patch
"@plusplusoneplusplus/coc": patch
---

The Rust front sends the live events of the Messages view itself when it owns the event stream, the Teams chats and the Slack and Telegram accounts. Off by default.
