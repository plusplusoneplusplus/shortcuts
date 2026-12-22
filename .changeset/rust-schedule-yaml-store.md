---
"@plusplusoneplusplus/coc-native": minor
"@plusplusoneplusplus/coc": patch
---

Schedule YAML writes, the storage snapshot's schedule runs and the repo event diff run on Rust in coc-native: user schedule files (`saveScheduleYaml`, `saveRepoScheduleYamls`, `deleteScheduleYaml`, `deleteRepoScheduleYamls`), `.github/schedules/` files (`writeRepoScheduleYaml`) and snapshot imports (`writeSnapshotScheduleYamls`) are written with a Rust port of js-yaml's `dump`, byte for byte; `schedule_runs` export, import, count and wipe (`snapshotScheduleRuns`, `importSnapshotScheduleRuns`, `countScheduleRuns`, `deleteAllScheduleRuns`); and `diffRepoItems`. coc keeps the per-repo write queue, the js-yaml reads and the legacy `schedules.json` migration. Behaviour is unchanged.
