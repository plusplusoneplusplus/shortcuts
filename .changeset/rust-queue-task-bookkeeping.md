---
"@plusplusoneplusplus/coc-native": minor
"@plusplusoneplusplus/forge": patch
"@plusplusoneplusplus/coc": patch
---

The task queue's bookkeeping when a task starts, finishes, retries or moves between the queue and the history, the choice of which queued tasks a cancellation relinks, the rollback of a failed admission and the queue stats now run in Rust. Queue behaviour and events are unchanged.
