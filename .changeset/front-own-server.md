---
"@plusplusoneplusplus/coc-native": patch
"@plusplusoneplusplus/coc": patch
---

Two CoC desktop servers that start at the same moment can no longer pick the same internal port, which made one show the other's data for a moment and then stop.
