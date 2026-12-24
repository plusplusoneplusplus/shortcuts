---
"@plusplusoneplusplus/coc-native": patch
---

With `COC_SERVICE_OWNER_SERVER_SERVICE`, `COC_STORE_OWNER_SETTINGS` and `COC_STORE_OWNER_SQLITE` on `server` (off by default), coc-server counts `GetServer`'s `data_stats` (what a wipe would delete) itself instead of asking Node. A damaged chat database now reports a separate error for the chats and for the repos, with the database's error code, as Node does.
