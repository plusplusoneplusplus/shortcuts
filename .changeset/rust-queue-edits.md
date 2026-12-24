---
"@plusplusoneplusplus/coc-native": minor
"@plusplusoneplusplus/forge": patch
"@plusplusoneplusplus/coc": patch
---

The task queue's edits now run in Rust: the drain-mode and queue-full checks when a task is added, moving a task up, down, to the top or to a position, inserting a pause marker, a task's queue position, and the freeze and delay-between-tasks limits with a timed freeze's deadline. Queue behaviour, errors and events are unchanged.
