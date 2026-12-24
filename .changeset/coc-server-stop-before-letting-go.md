---
"@plusplusoneplusplus/coc-native": patch
---

coc-server tells the agent to stop before it lets go: a Codex question that runs out of time is interrupted before the timeout is answered, and a Copilot chat stopped while its session is being set up is aborted before the session is detached and is never sent its prompt.
