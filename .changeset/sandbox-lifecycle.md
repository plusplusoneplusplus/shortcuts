---
"@plusplusoneplusplus/coc": minor
"@plusplusoneplusplus/coc-client": minor
---

Sandbox lifecycle: cleanup never loses work, and sandboxes are safe under concurrency.

- Idle (7 days) or resolved sandboxes that hold work are parked: uncommitted changes become a snapshot commit, the folder goes, the branch stays in the clone cache for 30 days. Parked sandboxes take no slot and come back with Restore sandbox (`POST /api/sandboxes/:id/restore`). Clean ones are removed as before.
- A sandbox whose chats are all resolved is released at the next hourly sweep.
- Every Git write to a shared clone runs alone, at most 2 sandboxes prepare at once, `requestId` makes a retried create return the first sandbox, and a restart fails sandboxes left preparing and prunes stale worktrees. Unused clones leave the cache after 30 days.
