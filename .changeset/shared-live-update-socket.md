---
"@plusplusoneplusplus/coc": patch
---

The dashboard's live-update listeners (comment threads, comment counts and totals, review comments, File Explorer) now share one reconnecting connection per server instead of opening a socket each. Comment threads now reconnect after a dropped connection.
