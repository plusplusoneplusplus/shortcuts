---
"@plusplusoneplusplus/coc": patch
"@plusplusoneplusplus/coc-desktop": patch
---

With `COC_SERVER_WITHOUT_NODE=1`, every finished part of the Rust server is on by itself, and the desktop app can run its server that way. Chat apps, phones and Freehand stay off there unless their switches are set. A switch set to `node` stops the start there.
