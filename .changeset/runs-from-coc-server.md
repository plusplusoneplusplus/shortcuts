---
"@plusplusoneplusplus/coc-native": patch
---

`coc-server` can answer `ListAutomationRuns` from the shared chat database. This needs `COC_SERVICE_OWNER_AUTOMATION_SERVICE`, `COC_STORE_OWNER_SCHEDULES` and `COC_STORE_OWNER_SQLITE` set to `server`; by default Node still answers.
