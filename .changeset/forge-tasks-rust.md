---
"@plusplusoneplusplus/coc-native": minor
"@plusplusoneplusplus/forge": major
"@plusplusoneplusplus/coc": patch
---

The Tasks panel's task tree scan and the from-feature folder reads run in Rust (coc-native `getFullTaskHierarchy`, `scanTaskArchiveFolder`, `readFeatureFolder`), with the plan-generation prompt helpers now exported from coc-native. Forge's `src/tasks` module is removed: its task file operations, `TaskManager`, discovery prompts and related-items writers had no callers. Behaviour is unchanged.
