---
"@plusplusoneplusplus/coc": patch
---

A pull request watch ends when its sandbox is deleted, with the reason "Its sandbox was deleted", and one left behind ends at its next look. When a watch cannot read its pull request, its status now says why, and it waits longer after each failure, up to an hour.
