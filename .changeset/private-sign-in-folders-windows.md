---
"@plusplusoneplusplus/coc": patch
"@plusplusoneplusplus/coc-native": patch
---

Teams and storage sign-ins on Windows no longer fail when PowerShell is slow to start: the folder that only you can open is made without it. A sign-in folder that failed once is tried again, not only after a restart.
