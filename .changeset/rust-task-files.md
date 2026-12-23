---
"@plusplusoneplusplus/coc-native": minor
"@plusplusoneplusplus/coc": patch
---

Task files (tree, reads, edits, moves, archive, settings) and file previews now run in Rust. Reading a task file from a folder outside the repo and its task folders is refused, and changing a task's status no longer garbles frontmatter that contains `$1` or `$&`.
