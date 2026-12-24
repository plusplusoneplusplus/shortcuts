---
"@plusplusoneplusplus/coc-native": patch
---

Without Node, coc-server opens the event channel and the remote servers at its start, dials them, and handles what other CoC servers send (thread and project messages, replies, finished thread runs, sandbox changes). Clean-ups of the event channel's old records no longer wait on a disk sync while holding its lock.
