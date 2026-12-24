---
"@plusplusoneplusplus/coc-native": patch
---

Started without a Node server (`COC_SERVER_WITHOUT_NODE=1`, off by default), coc-server makes and changes the task queues itself and stores and queues a new chat. It does not run the chat's turn yet, and does not take up the tasks queued before a restart.
