---
"@plusplusoneplusplus/coc": patch
---

Store PR pop-out review progress in the shared SQLite database instead of one JSON file per pull request. Existing progress, including pre-origin workspace files, is imported automatically the first time a pull request is opened.
