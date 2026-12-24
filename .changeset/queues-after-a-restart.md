---
"@plusplusoneplusplus/coc-native": patch
---

A restart that comes right after a new chat's task has started, but before its first message is stored, no longer keeps the server from starting: the chat waits in the queue again. Started without a Node server (`COC_SERVER_WITHOUT_NODE=1`, off by default), coc-server also brings the queues back after a restart: their pauses, what waited, and what the restart cut off, by `--queue-restart-policy` and `--queue-restart-delay`.
