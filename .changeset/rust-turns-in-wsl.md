---
"@plusplusoneplusplus/coc": patch
"@plusplusoneplusplus/coc-native": patch
---

Chat turns that coc-server runs (`COC_TURN_OWNER_<PROVIDER>=server`, off by default) also cover chats in WSL sandboxes: Claude, Codex and Copilot start, stop and compact there as they do from Node. Stopping a Copilot chat in WSL no longer takes the Linux process ids of its shells for Windows ones.
