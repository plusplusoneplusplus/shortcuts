---
"@plusplusoneplusplus/coc-native": patch
"@plusplusoneplusplus/coc": patch
---

The Rust front can answer the token usage and turn performance reads (`ServerService.ListTokenUsage`, `ListTurnPerformance`) from the chat database it owns, off by default (`COC_SERVICE_OWNER_SERVER_SERVICE`, with `COC_STORE_OWNER_SQLITE=server`).
