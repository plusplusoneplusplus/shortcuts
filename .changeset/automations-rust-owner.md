---
"@plusplusoneplusplus/coc-native": minor
"@plusplusoneplusplus/coc": patch
---

Schedule files can be owned by `coc-server` (`COC_STORE_OWNER_SCHEDULES=server`), which can then answer listing, reading, creating, updating and deleting automations itself (`COC_SERVICE_OWNER_AUTOMATION_SERVICE=server`). Both switches default to `node`. Schedules still fire from the Node server, which reads a schedule again when `coc-server` changes it.
