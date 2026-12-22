---
"@plusplusoneplusplus/coc-native": minor
"@plusplusoneplusplus/coc": patch
---

The plugin store's logic now runs in Rust: reading plugin folders and marketplace catalogs, GitHub tarball extraction, marketplace and plugin specs, install paths, and `plugins/state.json` with its installed-plugin records, enablement and update decisions. GitHub downloads and the folder moves stay in coc. Saved state, records and error messages are unchanged.
