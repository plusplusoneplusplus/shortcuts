---
"@plusplusoneplusplus/coc": patch
"@plusplusoneplusplus/coc-client": patch
"@plusplusoneplusplus/coc-dashboard": patch
---

An open dashboard tab now notices when the server serves different dashboard code (after an update and restart, or a rebuild) and shows a "CoC was updated" notice with a Reload button. The page carries the bundle's content hash (`__DASHBOARD_CONFIG__.buildId`) and `/api/health` reports the server's current one (`dashboardBuild`); the tab compares them on every socket reconnect and when it becomes visible again. A restart with the same code, a failed read or a 404 shows nothing. The tab never reloads by itself, and chat composers save unsent drafts on `pagehide`, so a reload keeps them.
