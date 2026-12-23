---
"@plusplusoneplusplus/coc": patch
"@plusplusoneplusplus/coc-native": patch
"@plusplusoneplusplus/coc-api": patch
"@plusplusoneplusplus/forge": patch
---

The Rust front follows chat lists itself when it owns the live update stream and the chat database (off by default). The pipeline-phase, pipeline-progress and item-process events, which nothing sent, are gone.
