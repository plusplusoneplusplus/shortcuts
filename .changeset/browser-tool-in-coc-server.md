---
"@plusplusoneplusplus/coc": patch
"@plusplusoneplusplus/coc-native": patch
---

With `COC_STORE_OWNER_AGENT_TOOLS`, `COC_STORE_OWNER_PAGE_SOCKETS` and `COC_STORE_OWNER_SERVER_BROWSER` all set to `server` (off by default), coc-server runs the agents' `browser` tool itself, in the open desktop window or its own Chromium, and saves the screenshots.
