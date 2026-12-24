---
"@plusplusoneplusplus/coc-native": patch
---

Without a Node server, coc-server writes its own log lines to `coc-service.ndjson` in the log folder and shows them in the live log, following `--log-level`, `--log-dir` and the config file's `logging`. Off by default.
