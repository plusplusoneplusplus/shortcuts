---
"@plusplusoneplusplus/coc": patch
---

Store Teams bridge connection history in the shared SQLite database instead of `teams-attempts.json`, writing only the attempt that changed rather than the whole history on every poll. Existing history is imported automatically; a corrupt history file no longer stops the history from loading.
