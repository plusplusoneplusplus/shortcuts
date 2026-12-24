---
"@plusplusoneplusplus/coc": patch
"@plusplusoneplusplus/coc-native": patch
---

coc-server without Node (off by default) also runs the chats of a project and of its sandbox threads with their tools: the ones that look at chats, projects, servers and threads, decisions, reminders and project instructions. A project's own chat starts each turn with the list of its threads. Starting a thread or messaging another project still needs Node and says so.
