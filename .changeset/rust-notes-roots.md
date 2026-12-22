---
"@plusplusoneplusplus/coc-native": minor
"@plusplusoneplusplus/coc": patch
---

Notes root and task root resolution run in Rust: the default, task-derived and configured Notes roots, their add/remove/list checks, and the task roots behind them (`resolveNotesRoot`, `createNotesRootOps`, `resolveTaskRoot`, `resolveAllTaskRoots` and related helpers now come from coc-native). Node `path.win32.normalize` parity: a bare drive normalizes to `C:.` and a trailing separator on an emptied relative path is kept.
