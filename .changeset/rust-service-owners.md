---
"@plusplusoneplusplus/coc-native": minor
"@plusplusoneplusplus/coc": patch
---

coc-server can answer Connect methods itself, one service at a time: `COC_SERVICE_OWNER_<SERVICE>=node|server` (default `node`, read once at start; a bad value stops the start). The first Rust handler is `SettingService.CheckClaudeProxy`, answered like the Node server's; every other method is still proxied to Node. Nothing changes unless the switch is set.
