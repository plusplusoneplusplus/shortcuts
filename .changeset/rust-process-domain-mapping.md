---
"@plusplusoneplusplus/coc-native": minor
"@plusplusoneplusplus/forge": major
"@plusplusoneplusplus/coc": patch
---

The process store's row mapping, fork, reset, prompt autocomplete and prompt-preview repair now run in Rust. `SqliteProcessStore` keeps its API and returns the same objects. forge no longer exports `serializeProcess` and `deserializeProcess`; the stats page passes processes straight to the native token-usage aggregation.
