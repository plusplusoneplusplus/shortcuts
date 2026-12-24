---
'@plusplusoneplusplus/coc': patch
'@plusplusoneplusplus/coc-native': patch
---

With COC_STORE_OWNER_RUNNING_WORK=server (off by default), coc-server follows and stops the commands that chats left running, fails tasks that hang, and ends the work of tasks marked failed.
