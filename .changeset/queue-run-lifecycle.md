---
"@plusplusoneplusplus/coc": patch
"@plusplusoneplusplus/coc-native": patch
"@plusplusoneplusplus/forge": patch
---

With coc-server as the owner of the task queues (`COC_STORE_OWNER_QUEUE=server`, off by default), it also follows each task to its end: slots, stops, retries and the pause after a failure.
