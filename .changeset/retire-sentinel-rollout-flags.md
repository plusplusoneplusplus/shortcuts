---
"@plusplusoneplusplus/coc": minor
"@plusplusoneplusplus/coc-client": minor
---

Retire the finished Sentinel rollout flags `features.sentinelNextSteps`, `features.sentinelTargetAutocomplete`, `features.sentinelAdditionalInstructions` and `features.sentinelTodoInlineNotes`. These features are now always on, and saved `false` values are ignored. `/api/config/runtime` keeps advertising `sentinelNextStepsEnabled` and `sentinelTargetAutocompleteEnabled` as `true` so older clients still detect support.
