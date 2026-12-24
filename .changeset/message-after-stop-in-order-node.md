---
"@plusplusoneplusplus/coc": patch
---

With chat turns running in Node, a message sent right after Stop comes after the stopped reply in the chat, whichever queue runs the chat. Stop waits up to 5 seconds for the reply to be stored, and a message sent after that waits for it too.
