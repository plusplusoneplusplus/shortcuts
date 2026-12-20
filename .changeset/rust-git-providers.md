---
"@plusplusoneplusplus/coc-native": minor
"@plusplusoneplusplus/coc": patch
---

Port the GitHub / Azure DevOps provider layer (`coc-git-providers`) to Rust in `coc-native`, and delete the TypeScript package. `coc` now imports the same API from `@plusplusoneplusplus/coc-native`.
