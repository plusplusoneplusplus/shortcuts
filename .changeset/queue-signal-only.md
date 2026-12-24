---
"@plusplusoneplusplus/coc": patch
---

A queue change no longer makes the server put together every waiting and running task of every repo; it only signals which queue changed, and clients read it as before.
