---
"@plusplusoneplusplus/coc": patch
---

Store For Each and Map Reduce runs in the shared SQLite database instead of per-run JSON folders. Existing runs are imported automatically the first time a workspace's runs are read.
