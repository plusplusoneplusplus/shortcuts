---
"@plusplusoneplusplus/coc-native": patch
"@plusplusoneplusplus/coc": patch
---

With `COC_STORE_OWNER_SCHEDULE_RUNS=server`, coc-server itself says which schedules run now and how their last run went, instead of asking the Node server. A repo's schedule files are read as soon as the repo is added.
