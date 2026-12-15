---
"@plusplusoneplusplus/coc": patch
---

Opening a project page sends less than half the requests (about 125 down to 55 in the first 10 seconds): a closed right panel no longer loads its file tree and file watch until it is first opened, and a few slow-changing reads (repo list, server info, settings, extensions) that were just answered are shared for one second. Chats, messages, queue and other live reads are shared only while in flight. Any write (RPC or REST) or server change signal ends the sharing.
