---
"@plusplusoneplusplus/coc": patch
---

Store PR and commit diff classifications (and their in-progress markers) in the shared SQLite database instead of one JSON file per head commit. Existing files, including pre-origin workspace copies, are merged in automatically the first time a classification is read, and stale entries are still pruned after 30 days.
