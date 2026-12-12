---
"@plusplusoneplusplus/coc": minor
---

Delete the server code for Sentinel Overtures (to-do wake rules) and PR outcome reviews. Stored wake rules stay in the database but never fire, and old queued PR outcome reviews are dropped instead of running. WhatsApp `list topics` no longer appends an Overtures section.
