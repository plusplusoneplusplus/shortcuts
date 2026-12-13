---
"@plusplusoneplusplus/coc": minor
"@plusplusoneplusplus/coc-client": major
"@plusplusoneplusplus/coc-dashboard": patch
---

Remove the leftover Sentinel prompt pieces (all already unreachable since Sentinel chats run as Ask): the dispatcher directive, the 1–3 "next steps" variant of `suggest_follow_ups`, the job-review rules in the system message, the Sentinel compaction prompt, `#` target context on steering, and per-chat additional instructions (`GET/PUT /api/processes/:id/additional-instructions`, `processes.getAdditionalInstructions`/`updateAdditionalInstructions`, and the dashboard dialog). `/api/config/runtime` no longer advertises `sentinelNextStepsEnabled` or `sentinelTargetAutocompleteEnabled`.
