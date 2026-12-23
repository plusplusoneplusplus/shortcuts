---
"@plusplusoneplusplus/coc-native": minor
"@plusplusoneplusplus/coc": minor
---

coc-server runs the Copilot and Claude chat turns of its own task queue from start to end (`COC_TURN_OWNER_COPILOT=server`, `COC_TURN_OWNER_CLAUDE=server` with `COC_STORE_OWNER_SQLITE`, `COC_STORE_OWNER_QUEUE` and `COC_STORE_OWNER_AGENT_TOOLS` set to `server`), off by default. `/goal`, Ralph, task, comment, commit and note chats' first messages and chats in WSL folders still run in Node.
