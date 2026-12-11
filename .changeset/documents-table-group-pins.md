---
"@plusplusoneplusplus/coc": patch
---

Store group pins in the shared SQLite database instead of a per-repo `group-pins.json` file. Existing pins are imported automatically the first time a repo's pins are read.
