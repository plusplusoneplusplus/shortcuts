---
"@plusplusoneplusplus/coc-agent-sdk": patch
"@plusplusoneplusplus/coc": patch
---

A Copilot chat with no model picked no longer fails when the repo's default model has left the account's model list: the turn runs on Auto, as it already did for the CLI's own default. A model picked for the chat still fails with the clear "not available" error.
