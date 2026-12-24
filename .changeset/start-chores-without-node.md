---
"@plusplusoneplusplus/coc-native": patch
"@plusplusoneplusplus/forge": patch
"@plusplusoneplusplus/coc-desktop": patch
---

Started without a Node server (`COC_SERVER_WITHOUT_NODE=1`, off by default), coc-server makes the Global and My Work workspaces and installs CoC's skills itself. The desktop app keeps CoC's skills outside its archive, where Rust code and agents can read them.
