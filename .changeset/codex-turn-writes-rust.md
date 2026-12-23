---
"@plusplusoneplusplus/coc-native": minor
"@plusplusoneplusplus/forge": minor
"@plusplusoneplusplus/coc": patch
---

A Codex chat turn run in coc-server (`COC_TURN_OWNER_CODEX=server`) is also stored and streamed by coc-server when it owns the chat database (`COC_STORE_OWNER_SQLITE=server`), off by default. Node no longer writes that turn, and a turn coc-server cannot store fails with an error naming the switch. The phone apps' messages stream and the chat's reply in GetChat and UpdateChat read such a turn from coc-server's live turn. Its live rows carry tool approvals and tool progress as Node's do, and process updates made from the chat's head are stored in one step with that head.
