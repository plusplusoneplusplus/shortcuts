---
"@plusplusoneplusplus/coc-native": patch
---

Removed the `COC_STORE_OWNER_NOTES_INDEX` switch. coc-server never read it, and setting it only stopped the Node server from building its own Notes content index. The Notes index itself is unchanged.
