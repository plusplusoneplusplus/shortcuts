---
"@plusplusoneplusplus/coc": patch
"@plusplusoneplusplus/coc-native": patch
---

One set of config file rules in Rust checks `config.yaml` for both servers, and the Rust front can read and save every setting, off by default (`COC_SERVICE_OWNER_SETTING_SERVICE`, `COC_STORE_OWNER_SETTINGS`, and `COC_STORE_OWNER_ACCOUNTS` for the account settings).
