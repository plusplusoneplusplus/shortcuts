---
"@plusplusoneplusplus/coc": minor
---

Task and diff comments are now stored in the shared SQLite database instead of one JSON file per file or diff. Existing comments are imported automatically the first time a workspace's comments are opened, and the old folder is kept as `<folder>.imported`.
