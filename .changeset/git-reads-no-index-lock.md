---
"@plusplusoneplusplus/coc-native": patch
---

Checking for uncommitted changes and reading a merge's conflicts no longer take Git's index lock, so a checkout or commit made at the same moment no longer fails with "index.lock: File exists".
