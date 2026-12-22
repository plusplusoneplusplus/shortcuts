---
"@plusplusoneplusplus/coc-native": minor
"@plusplusoneplusplus/coc": patch
---

The CI auto-fix's GitHub calls now run in Rust: listing a failing workflow run's jobs, downloading the failed jobs' logs (or their annotations), classifying them and cutting the excerpt, and re-running infrastructure-failed jobs (coc-native `fetchCiFailureLogs`, `rerunCiFailedJobs`). Which service reads a watched PR and the status snapshot it becomes (`prServicePlan`, `prStatusSnapshot`, `branchMergedTarget`), and which wake-up runs early when a PR merges or closes (`pickPrSettledWake`), are decided in Rust too. coc-native drops the now unused `classifyCiFailedJob` and `buildCiFailureExcerpt` exports. Requests, results and texts are unchanged.
