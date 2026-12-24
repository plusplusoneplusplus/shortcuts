---
"@plusplusoneplusplus/coc-native": patch
---

Started without a Node server (`COC_SERVER_WITHOUT_NODE=1`, off by default), coc-server lets its queues finish before it stops, up to `--drain-timeout` seconds (30), unless `--no-drain` is given or a second signal comes. The chats that a stop or restart cuts off are written down and continue at the next start. Restarting the server from the dashboard works without Node too.
