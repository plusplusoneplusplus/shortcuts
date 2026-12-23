---
"@plusplusoneplusplus/coc-native": minor
"@plusplusoneplusplus/forge": patch
"@plusplusoneplusplus/coc": patch
---

The chat database can be owned by `coc-server` (`COC_STORE_OWNER_SQLITE=server`): it opens and upgrades `processes.db` and does the checkpoints, and the Node server joins it. The switch defaults to `node`. `coc admin compact-db --vacuum` now refuses while a server has the database open.
