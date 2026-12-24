---
"@plusplusoneplusplus/coc-native": patch
---

Started without a Node server (`COC_SERVER_WITHOUT_NODE=1`, off by default), coc-server also deals with usage limits: a chat whose provider hit one continues when it resets, and with `queue.quotaAutoPause` on the queues pause while little of a plan is left. `queue.quotaAutoPause` in the config file now takes effect; it was read and then ignored, with a Node server too.
