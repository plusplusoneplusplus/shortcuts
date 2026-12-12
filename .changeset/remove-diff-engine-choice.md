---
"@plusplusoneplusplus/coc": patch
"@plusplusoneplusplus/coc-client": patch
---

File diffs no longer offer a Classic/Editor choice. Diffs always open in the editor (Monaco) when both file versions load, and switch to the classic viewer only for content the editor cannot show (binary, too large, failed to load) or for patch-only views. The `features.diffEngineToggle` setting and the saved `diffEngine` preference are removed; old values are ignored.
