---
"@plusplusoneplusplus/coc-native": minor
"@plusplusoneplusplus/coc": major
---

The implement-plan PR-submit prompt and result parser, the queue's resolved-prompt view and the legacy queue image-file reader now run in Rust through coc-native (`buildImplementPlanPrSubmitPrompt`, `parseImplementPlanPrSubmitResult`, `getImplementPlanReference`, `resolveTaskPrompt`, `ImageBlobStore`). `@plusplusoneplusplus/coc/server` no longer exports `ImageBlobStore`; its unused `saveImages`, `deleteImages` and `getBlobsDir` are removed.
