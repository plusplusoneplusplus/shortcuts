---
"@plusplusoneplusplus/coc-native": patch
"@plusplusoneplusplus/coc": patch
---

`coc-server` answers its own services' reads inside a `BatchReads` call and sends only the others to the Node server. Nothing changes while every `COC_SERVICE_OWNER_*` switch is `node`, the default.
