---
"@plusplusoneplusplus/coc-native": patch
"@plusplusoneplusplus/coc": patch
---

`coc-server` can answer the project and repo reads (`GetProject`, `ListRepos`, `ListContextItems`) itself. Off by default: `COC_SERVICE_OWNER_PROJECT_SERVICE=server` turns it on, and needs `COC_STORE_OWNER_SQLITE=server`.
