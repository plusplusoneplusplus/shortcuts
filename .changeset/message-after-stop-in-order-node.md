---
"@plusplusoneplusplus/coc": patch
---

With chat turns running in Node, a message sent right after Stop comes after the stopped reply in the chat, whichever queue runs the chat. Stop stores the stopped reply (also an empty one) at once, before it answers and before the next message can be delivered, so a restart after Stop keeps it too. The turn's own final write reuses it, so it is stored once. The turn is told apart by its controller and queue task, so a final write that comes late, after the next turn started, still reuses its own reply and leaves the newer turn alone. If Stop cannot store the reply, it fails with STOPPED_REPLY_NOT_STORED, and the chat stays locked until the turn has stored it.
