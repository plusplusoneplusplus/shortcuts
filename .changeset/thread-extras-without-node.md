---
"@plusplusoneplusplus/coc": patch
"@plusplusoneplusplus/coc-native": patch
---

On a coc-server that runs without Node (off by default), a project's thread can start on another server from the app. The project's plugins, skills and MCP servers go along; one that can't be read keeps the thread from starting and is named.
