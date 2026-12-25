---
"@plusplusoneplusplus/coc": patch
"@plusplusoneplusplus/coc-native": patch
---

When the Rust server handles remote servers, a Dev Tunnel or SSH connection that is lost while the server list is read keeps its reason and is connected again after the usual wait, not at once.
