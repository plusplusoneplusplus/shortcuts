---
"@plusplusoneplusplus/coc-native": patch
---

`coc-server` can answer a chat's messages (`ChatService.ListMessages`) from the shared chat database when it owns the service and the database (`COC_SERVICE_OWNER_CHAT_SERVICE=server`, `COC_STORE_OWNER_SQLITE=server`). By default Node still answers.
