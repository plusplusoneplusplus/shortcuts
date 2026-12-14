---
"@plusplusoneplusplus/coc": patch
---

Sandbox chats can open pull requests with `create_pull_request` again. The tool picks the sandbox's own repo (the only writable one, or the one named with the new `repository` argument) instead of the sandbox folder, never the project's own checkout. The chat binding and Auto-fix CI & conflicts monitor follow that repo.
