---
"@plusplusoneplusplus/coc-native": patch
"@plusplusoneplusplus/coc": patch
---

`coc serve` started by `coc-server` stops when `coc-server` is killed or crashes, on macOS and Windows too. It used to keep running there with nobody able to reach it, holding the data a restarted server uses. Running work is not drained in that case.
