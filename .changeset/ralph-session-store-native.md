---
"@plusplusoneplusplus/coc-native": minor
"@plusplusoneplusplus/coc": patch
---

The Ralph session store (progress.md, context.md and session.json under each workspace's `ralph-sessions` folder) now runs in coc-native. Stored sessions load unchanged, and concurrent updates to one session no longer lose a change.
