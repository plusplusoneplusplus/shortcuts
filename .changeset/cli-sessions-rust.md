---
"@plusplusoneplusplus/coc": patch
"@plusplusoneplusplus/coc-native": patch
---

`coc-server` lists and imports Copilot CLI sessions itself when `COC_SERVICE_OWNER_CHAT_SERVICE` and `COC_STORE_OWNER_SQLITE` are `server`, and lists the built-in prompts when `COC_SERVICE_OWNER_EXTENSION_SERVICE` is (off by default).
