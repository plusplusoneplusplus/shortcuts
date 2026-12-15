---
"@plusplusoneplusplus/coc": patch
---

Opening a project page sends less than half the requests (about 125 down to 52 in the first 10 seconds): a closed right panel no longer loads its file tree and file watch until it is first opened, and an identical read that was just answered is shared for one second instead of being sent again, until a write or a server change signal.
