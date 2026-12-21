---
"@plusplusoneplusplus/coc": minor
"@plusplusoneplusplus/forge": minor
"@plusplusoneplusplus/coc-native": patch
---

Fold the coc-agent-sdk package into coc (`src/agents`, export `@plusplusoneplusplus/coc/agents`). The agent contract types are generated into coc-native; forge owns the tool contract, `SupportedProvider`, `BackgroundTasksInfo` and the AI timeouts, and drops its unused review module.
