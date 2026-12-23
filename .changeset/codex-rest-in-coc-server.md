---
"@plusplusoneplusplus/coc-native": minor
"@plusplusoneplusplus/coc": patch
---

With `COC_TURN_OWNER_CODEX=server`, no Codex process starts in Node any more: the account quota read, thread compaction and the model list run in coc-server too (`store/codex_turns/{rateLimits,compact,models}`), answering as the in-process calls do; Codex turns in WSL run there with the `wsl.exe` launch Node computes; and a turn's `run` holds it to its idle window and wall-clock cap (`idleTimeoutMs`, `timeoutMs`) with Node's timeout messages.
