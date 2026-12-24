---
"@plusplusoneplusplus/coc": patch
---

With chat turns running in Node, a message sent right after Stop comes after the stopped reply in the chat, whichever queue runs the chat. Stop stores the stopped reply (also an empty one) at once, before it answers and before the next message can be delivered, so a restart after Stop keeps it too. The turn's own final write reuses it, so it is stored once.
