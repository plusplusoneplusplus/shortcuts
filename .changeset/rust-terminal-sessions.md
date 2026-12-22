---
"@plusplusoneplusplus/coc-native": minor
"@plusplusoneplusplus/coc": patch
---

Terminal session bookkeeping and persistence run in Rust. `TerminalSessionManager`, `TerminalPersistence` and the terminal session types now come from coc-native. A terminal closed by the user no longer has its saved files re-created when its shell exits afterwards.
