---
"@plusplusoneplusplus/coc": patch
"@plusplusoneplusplus/coc-dashboard": patch
---

Restart recovery no longer misses running chats. The restart record now lists every chat with a live provider turn, not only running queue tasks, so a chat continued after Stop is included. Startup saves the chats its sweep failed into the record before scheduling resumes, so a crash or restart during recovery still resumes them on the next startup, each once. A turn cut off by a server restart now says "Server restarted" instead of "This turn timed out".
