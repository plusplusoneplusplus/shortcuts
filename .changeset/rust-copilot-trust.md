---
"@plusplusoneplusplus/coc-native": patch
"@plusplusoneplusplus/coc": patch
---

The Copilot CLI's trusted folder list (`~/.copilot/config.json`) is now read and updated in Rust. Behaviour is unchanged, except that a list holding a non-folder value no longer stops CoC from adding the new folder.
