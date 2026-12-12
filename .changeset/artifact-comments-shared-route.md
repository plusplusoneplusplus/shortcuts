---
"@plusplusoneplusplus/coc": minor
"@plusplusoneplusplus/coc-client": minor
"@plusplusoneplusplus/coc-dashboard": patch
---

Artifact and canvas comments use the shared comment route (`kind=artifact`, key = record id) and the comment + replies model (`selectedText`, `comment`). They stay in the record's `comments.json`; older entries are read in the new shape and saved that way on the next change. The `/canvases/:id/comments` and `/artifacts/:id/comments` routes and the matching client methods are removed. Comment kinds whose store can lock supply an atomic `update`, which the shared routes use for every change.
