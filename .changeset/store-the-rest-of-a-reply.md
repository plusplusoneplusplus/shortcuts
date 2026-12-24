---
"@plusplusoneplusplus/coc-native": patch
---

In chat turns that coc-server runs, reply text that nothing follows (a long command, an after-script, a goal check) is stored at most 5 s after the last write, so a crash then no longer loses it.
