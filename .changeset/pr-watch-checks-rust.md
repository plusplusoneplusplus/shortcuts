---
"@plusplusoneplusplus/coc-native": patch
"@plusplusoneplusplus/coc": patch
---

With `COC_STORE_OWNER_PR_WATCHES=server` (off by default), coc-server also reads the watched pull requests itself: their checks, merge state and failure logs, and the re-run of jobs that the network broke.
