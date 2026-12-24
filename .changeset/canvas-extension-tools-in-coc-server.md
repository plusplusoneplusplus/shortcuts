---
"@plusplusoneplusplus/coc": patch
"@plusplusoneplusplus/coc-native": patch
---

With `COC_STORE_OWNER_CANVAS_EXTENSIONS=server` (off by default, and now needing `COC_STORE_OWNER_SQLITE=server`), coc-server runs canvas extensions as a whole: which ones run, the canvases a chat opens, publishing the ones an agent makes, and the agent's canvas tools. Node only answers what an extension asks about its chat.
