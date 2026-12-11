---
"@plusplusoneplusplus/coc": patch
---

Store the Pull Requests tab's "Recently opened" list in the shared SQLite database instead of JSON files. Existing entries, including pre-origin workspace files, are merged in automatically the first time the list is read.
