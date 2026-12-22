---
"@plusplusoneplusplus/coc-native": minor
"@plusplusoneplusplus/coc": patch
---

Chat-loop crons, wakeups and repo schedules run on Rust in coc-native: the cron, wakeup and schedule-run stores (`NativeCronStore`, `NativeWakeupStore`, `NativeScheduleRunStore`), the cron tick guards and lifecycle rules (`cronTickAction`, `completeCronTick`, `pauseCron`, `resumeCron`, `cancelCron`, `expireCron`, `wakeupDelayMs`, `wakeupTimes`), repo schedule files and their `on:` blocks (`repoScheduleFromFile`, `parseRepoScheduleOnBlock`, `toRepoScheduleOnBlock`, `repoScheduleOnBlockError`, `repoScheduleId`) and the repo schedule overrides file (`NativeRepoScheduleOverrideStore`). coc keeps the timers, the queue enqueue and the YAML parse, and no longer exports `SqliteScheduleRunPersistence` or the `CronStore` class. Behaviour is unchanged.
