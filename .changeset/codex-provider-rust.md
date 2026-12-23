---
"@plusplusoneplusplus/coc-native": minor
"@plusplusoneplusplus/coc": patch
---

coc-server can run whole Codex chat turns from its own queue in its chat runner (`COC_TURN_OWNER_CODEX=server` with the queue, the chat database and the agents' tools owned by coc-server; off by default), on a `codex app-server` of its own (warm per chat, stop, steer, rollout usage and compactions), with every layer of a wrapped shell command (`bash -lc`, PowerShell, `cmd /c`) screened by the dangerous-command guard.
