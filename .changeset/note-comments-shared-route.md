---
"@plusplusoneplusplus/coc": minor
"@plusplusoneplusplus/coc-client": minor
"@plusplusoneplusplus/coc-dashboard": patch
---

Note comments use the shared comment route (`kind=note`, optional `root`) and the comment + replies model. The `.comments.json` sidecar is now version 2; version 1 thread sidecars are read and rewritten on the next change. Replies can be edited and deleted for every comment kind. The old `/notes/comments` and `/notes/batch-resolve` routes and their client methods are removed, and a note comment's anchor is saved again after edits move its text.
