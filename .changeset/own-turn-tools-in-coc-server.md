---
"@plusplusoneplusplus/coc": patch
"@plusplusoneplusplus/coc-native": patch
---

A CoC server that runs without Node (`--without-node`, off by default) puts the tools of a chat turn together itself, as Node does. It can't show approval cards yet, so a tool or command that the user has to approve is refused. The chats of projects and sandboxes still need Node.
