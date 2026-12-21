---
"@plusplusoneplusplus/coc": patch
---

A chat opened directly in a repo that belongs to a project now keeps that project's read-only repos read-only (the Copilot sandbox and the repo context block list them), instead of only chats opened in the project itself.

Claude chats no longer get read-only folders as added directories (which its sandbox made writable); they read them through `Read(...)` allow rules and `Edit(...)` deny rules block edits and shell writes there.
