---
"@plusplusoneplusplus/coc-native": minor
"@plusplusoneplusplus/coc": patch
---

coc-server answers `ForkChat`, `DeleteMessage`, an edited or retried message and every field of `UpdateChat` when it owns the task queues and ChatService. Off by default. Trying again a message that holds only images sends it again: before, the chat went back to it and the message was lost.
