---
"@plusplusoneplusplus/coc-native": patch
---

`coc-server` can answer `ListAutomationRuns` and `GetCommit` from the shared chat database when it owns the service and the database (`COC_STORE_OWNER_SQLITE=server`). By default Node still answers.
