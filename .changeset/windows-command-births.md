---
'@plusplusoneplusplus/coc-native': patch
---

On Windows, coc-server reads when a chat's left-over command started from Windows itself, so a slow start of PowerShell no longer keeps it from being stopped.
