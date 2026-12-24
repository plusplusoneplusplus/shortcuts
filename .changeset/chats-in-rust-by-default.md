---
"@plusplusoneplusplus/coc": minor
"@plusplusoneplusplus/coc-native": minor
"@plusplusoneplusplus/coc-desktop": minor
---

The desktop app's chat database now belongs to the new Rust server. The first start after the update backs it up, checks the copy and moves it, usually in a few seconds. If that can't be done, CoC says why, leaves the chats as they are, and offers to open with the old server. `coc serve` does the same when it starts through coc-server. `COC_STORE_OWNER_SQLITE=node` keeps the chats with the old server.
