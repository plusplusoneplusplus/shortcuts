---
"@plusplusoneplusplus/forge": patch
"@plusplusoneplusplus/coc": patch
---

Worktrees are created and removed through one Forge helper (`addWorktree`, `removeWorktree`) used by PR submission, Git worktrees and sandboxes. Checkouts get a 10 minute timeout instead of 30 seconds, so a large repository's worktree is no longer killed halfway, and the target path is translated for repositories inside WSL.
