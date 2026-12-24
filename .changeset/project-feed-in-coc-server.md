---
"@plusplusoneplusplus/coc-native": patch
---

coc-server lists a project's chats together with its repos' chats itself, instead of asking Node, when it owns the chat database, the task queues and ChatService (off by default).
