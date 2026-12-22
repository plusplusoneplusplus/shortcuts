---
"@plusplusoneplusplus/coc-native": minor
"@plusplusoneplusplus/coc": patch
---

`search_conversations`, `get_conversation` and `list_workspaces` now run in coc-native. Their `since` and `until` dates must be ISO 8601, as the tools already told the model; other date styles now get the "Expected an ISO 8601 datetime" error.
