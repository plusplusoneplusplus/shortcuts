---
"@plusplusoneplusplus/coc-native": patch
"@plusplusoneplusplus/coc": patch
---

With `COC_STORE_OWNER_SCHEDULE_RUNS=server`, coc-server itself says which schedules run now and how their last run went, and reads all schedules at its start and once a minute, so they also start at their time without a Node server.
