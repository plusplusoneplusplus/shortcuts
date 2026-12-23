---
"@plusplusoneplusplus/coc": patch
"@plusplusoneplusplus/coc-native": patch
---

With `COC_SERVICE_OWNER_SERVER_SERVICE=server` and `COC_STORE_OWNER_SETTINGS=server` (off by default), coc-server answers `GetServer` from its live settings, chats and voice, and asks the Node server only for what that process knows.
