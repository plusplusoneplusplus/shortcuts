---
"@plusplusoneplusplus/coc-native": minor
"@plusplusoneplusplus/coc": patch
---

Copilot chat turns can run their Copilot CLI in coc-server instead of the Node server, behind `COC_TURN_OWNER_COPILOT=server` (off by default). coc-server starts `copilot --headless --stdio` with the environment Node gives it and relays its JSON-RPC over the internal channel in order; CoC's Copilot client, permissions, ask_user, tools, model fallback, stop and steering stay in Node unchanged. When coc-server cannot run the CLI (or the CLI is in WSL), the turn fails and never runs in Node.
