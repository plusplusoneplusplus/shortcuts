---
"@plusplusoneplusplus/coc-native": minor
"@plusplusoneplusplus/coc": patch
---

PR auto-repair triggers decide in Rust: the CI-failure monitor's evaluator (CI transitions, retry caps, infra reruns, conflict repair budget), the CI infrastructure-failure classifier, failed-job log excerpts and the repair prompt texts now run in coc-native, and trigger records are read and written by coc-native's trigger store. Behaviour is unchanged.
