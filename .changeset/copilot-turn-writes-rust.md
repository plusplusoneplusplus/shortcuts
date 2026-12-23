---
"@plusplusoneplusplus/coc-native": minor
"@plusplusoneplusplus/coc": patch
---

A Copilot chat turn run in coc-server (`COC_TURN_OWNER_COPILOT=server`) is also stored and streamed by coc-server when it owns the chat database (`COC_STORE_OWNER_SQLITE=server`), off by default, as Codex turns are. A turn whose reply cannot be stored fails.
