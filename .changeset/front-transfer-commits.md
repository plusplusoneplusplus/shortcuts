---
"@plusplusoneplusplus/coc-native": patch
---

With `COC_STORE_OWNER_REMOTE_SERVERS=server`, coc-server now answers `ServerService.TransferCommits` itself (copying commits between this server and remote servers), so all remote server methods are served in one place.
