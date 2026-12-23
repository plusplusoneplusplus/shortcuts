---
"@plusplusoneplusplus/coc-native": patch
"@plusplusoneplusplus/coc": patch
---

Saved environments are kept by Rust code, for the Node server too. A damaged `environments.json` or `environments-secrets.json` is now an error instead of being replaced by the next change. `coc-server` can answer these calls itself with `COC_SERVICE_OWNER_PROJECT_SERVICE=server` (off by default).
