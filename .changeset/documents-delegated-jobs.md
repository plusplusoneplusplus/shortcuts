---
"@plusplusoneplusplus/coc": patch
---

Store the delegated-job ledger (Sentinel hand-offs and their results) in the shared SQLite database instead of a JSON file per workspace. An existing ledger is imported automatically the first time it is read.
