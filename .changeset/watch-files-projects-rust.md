---
"@plusplusoneplusplus/coc": patch
"@plusplusoneplusplus/coc-native": patch
---

Live file changes and the live project list can come from the Rust server with COC_SERVICE_OWNER_EVENT_SERVICE=server; the project list needs COC_STORE_OWNER_SQLITE=server too (both off by default).
