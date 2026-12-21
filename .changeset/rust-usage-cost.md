---
'@plusplusoneplusplus/coc-native': minor
'@plusplusoneplusplus/forge': major
'@plusplusoneplusplus/coc': patch
---

Token usage pricing and totals (Copilot price table, conversation cost estimates, admin token stats, project chat usage) now run in Rust in coc-native. Forge no longer exports `estimateCopilotTokenCost`, `computeConversationCostEstimate`, `aggregateTokenUsageStats`, `aggregateChatUsage`, `sumTokenUsage` and the pricing helpers; import them from `@plusplusoneplusplus/coc-native`.
