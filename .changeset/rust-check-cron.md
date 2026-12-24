---
"@plusplusoneplusplus/coc": patch
---

coc-server answers the schedule form's cron check itself when it owns the schedules, and names this computer's time zone as Node does (`UTC`, not `Etc/UTC`).
