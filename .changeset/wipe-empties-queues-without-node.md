---
"@plusplusoneplusplus/coc-native": patch
---

With `COC_SERVER_WITHOUT_NODE=1` (off by default), deleting all data also empties the queues, so a task that was just ending is not stored again.
