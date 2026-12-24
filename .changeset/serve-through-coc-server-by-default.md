---
"@plusplusoneplusplus/coc": patch
"@plusplusoneplusplus/coc-native": patch
---

`coc serve` starts through coc-server, the Rust part of CoC, without a switch. It needs the coc-server program that is built with CoC's native parts; without one it ends with code 78 and says so. The first start moves the chat database there, with a backup. Set `COC_SERVE_RUST_FRONT=0` to start the Node server directly as before.
