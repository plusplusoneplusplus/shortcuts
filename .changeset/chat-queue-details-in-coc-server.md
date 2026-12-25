---
"@plusplusoneplusplus/coc": patch
"@plusplusoneplusplus/coc-native": patch
---

While coc-server has the task queues, it answers every `GetChat` itself: job previews, chats that wait in the queue, and a queued chat's task, images, prompt and providers. They work without Node too.
