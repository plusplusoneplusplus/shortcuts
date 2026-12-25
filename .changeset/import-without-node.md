---
"@plusplusoneplusplus/coc-native": patch
---

With `COC_SERVER_WITHOUT_NODE=1` (off by default), importing exported data works without a Node server: the queue and the open canvases are reset around it, and the dashboard shows the imported data at once.
