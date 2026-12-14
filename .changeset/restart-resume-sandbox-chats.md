---
"@plusplusoneplusplus/coc": patch
---

Resume chats a server restart or update cut off mid-turn, including sandbox chats whose provider exited with 143 before the server did. The restart records its in-flight runs first; startup resumes only those runs once and leaves cancelled, finished, deleted and real failures alone. Queue stats now count running work (running tasks plus running chats, each once), so busy and update checks see sandbox chats.
