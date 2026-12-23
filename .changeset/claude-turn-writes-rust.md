---
"@plusplusoneplusplus/coc": patch
"@plusplusoneplusplus/coc-native": patch
---

A Claude chat turn run in coc-server (`COC_TURN_OWNER_CLAUDE=server`) is also stored and streamed by coc-server when it owns the chat database (`COC_STORE_OWNER_SQLITE=server`), off by default, as a Codex turn is. A turn coc-server cannot store fails with an error naming the switch.
