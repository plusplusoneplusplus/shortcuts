---
"@plusplusoneplusplus/coc-native": patch
---

coc-server answers the address that starts a schedule with its API token (`POST /api/workspaces/<id>/schedules/<id>/fire`) with `COC_STORE_OWNER_SCHEDULE_RUNS=server`. Off by default.
