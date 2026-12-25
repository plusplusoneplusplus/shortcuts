---
"@plusplusoneplusplus/coc": minor
"@plusplusoneplusplus/coc-native": minor
---

Only `coc-server` keeps, starts and answers schedules, chat automations, dream cards and Ralph sessions. `COC_SERVICE_OWNER_AUTOMATION_SERVICE=node`, `COC_STORE_OWNER_SCHEDULES=node` and `COC_STORE_OWNER_SCHEDULE_RUNS=node` stop the start with a message, and so does `=node` for what these need (`COC_STORE_OWNER_QUEUE`, `COC_STORE_OWNER_CHAT_TIMERS`, `COC_STORE_OWNER_AGENT_CATALOG`, `COC_STORE_OWNER_SQLITE`).
