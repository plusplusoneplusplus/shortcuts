---
"@plusplusoneplusplus/coc-native": minor
"@plusplusoneplusplus/forge": major
"@plusplusoneplusplus/coc": patch
---

Move skill resolving, source detection, scanning, installing, the bundled-skill registry and updater, and instruction/prompt-file discovery from forge to Rust in coc-native. Forge drops these exports and the `./discovery` entry point; import them from coc-native instead.
