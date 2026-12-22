---
"@plusplusoneplusplus/coc-native": minor
"@plusplusoneplusplus/forge": major
"@plusplusoneplusplus/coc": patch
---

Large pasted prompts are now moved to `paste-context` files, and stale ones cleaned up, in Rust (`rewriteLargePrompt`, `cleanupAllStalePasteFiles` and `pasteThreshold` in coc-native). forge drops its unused runtime helpers (timeout, retry, policy, concurrency limiter), file, glob, process-monitor and template-engine utilities, its paste-context and final-reply wrappers, and the unused `startProcess`, `waitForHealth`, `defaultHealthChecker` and DevTunnel port-parser exports of `forge/connectors`; use coc-native's `finalReplyText`, `latestNoteText` and `substituteTemplate` instead.
