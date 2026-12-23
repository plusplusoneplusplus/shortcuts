---
"@plusplusoneplusplus/coc-native": minor
---

coc-server can run a prepared Codex chat turn by itself on a `codex app-server` of its own (warm per chat, stop, steer, rollout usage and compactions), with every layer of a wrapped shell command (`bash -lc`, PowerShell, `cmd /c`) screened by the dangerous-command guard. Nothing uses it yet.
