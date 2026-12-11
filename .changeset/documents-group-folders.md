---
"@plusplusoneplusplus/coc": patch
---

Store group folder assignments in the shared SQLite database instead of a per-repo `group-folders.json` file. Existing assignments are imported automatically the first time a repo's folders are read.
