---
"@plusplusoneplusplus/coc-native": minor
"@plusplusoneplusplus/coc": patch
---

`coc-server` runs the local Git operations of `GitService.Run` (stage, commit, reset, branches, stash, merge, cherry-pick and history rewrites) in Rust when Git is switched to it, and tells the Node server what changed. The default stays Node.
