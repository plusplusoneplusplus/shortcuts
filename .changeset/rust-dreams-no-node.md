---
"@plusplusoneplusplus/coc": patch
---

Without Node, coc-server runs dreams on its own: it says which repos may dream, queues an idle repo's dream, runs the dream task, closes its chat and keeps the run's task group, and takes manual dreams from CreateChat.
