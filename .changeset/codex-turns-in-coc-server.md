---
"@plusplusoneplusplus/coc-native": minor
"@plusplusoneplusplus/coc": patch
---

Codex chat turns can run in coc-server instead of the Node server, behind `COC_TURN_OWNER_CODEX=server` (off by default). coc-server runs the `codex app-server` process and the turn's translation, and streams the turn's outputs back to Node over the internal channel; stop, steering and command approvals reach the running turn. When coc-server cannot run the turn, it fails and never runs in Node.
