---
"@plusplusoneplusplus/coc": minor
"@plusplusoneplusplus/coc-client": minor
"@plusplusoneplusplus/coc-dashboard": patch
---

Task file comments and diff comments now share one REST route, `/api/workspaces/:ws/comments?kind=file|diff&key=...`, with `counts`, `totals`, `resolve`, `replies` and `ask-ai` under it, and one typed client, `client.comments`. The old `/api/comments/...`, `/api/diff-comments/...`, `/api/diff-comment-counts/...`, `/api/diff-comment-totals/...` and `/tasks/comment-counts` routes and the matching `tasks.*Comment*` and `git.*DiffComment*` client methods are removed. Resolving one work item plan comment with AI now resolves only that comment.
