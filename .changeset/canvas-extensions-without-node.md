---
"@plusplusoneplusplus/coc-native": patch
---

With `COC_SERVER_WITHOUT_NODE=1` (off by default), a chat's canvas extensions start and stop with it, run their commands and open their pages. An extension can't use the chat's tools there yet. With `COC_STORE_OWNER_CANVAS_EXTENSIONS=server`, coc-server also answers `RunCanvas` for an extension's canvas itself.
