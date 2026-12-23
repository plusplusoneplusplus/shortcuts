---
"@plusplusoneplusplus/coc-native": minor
"@plusplusoneplusplus/coc": patch
---

With `COC_TURN_OWNER_ACP=server`, coc-server also lists Freehand's models and reads the usage and compactions in its session journal (`store/freehand/*` on the internal channel), so Node runs nothing of Freehand's. `freehand models` output is now parsed in Rust for both owners. Off by default.
