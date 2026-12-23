---
"@plusplusoneplusplus/coc-native": patch
---

With `COC_STORE_OWNER_REMOTE_SERVERS=server`, coc-server now saves the identity a remote server answered with, as Node does, so a thread started while that server is down waits for it, also after a restart.
