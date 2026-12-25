---
"@plusplusoneplusplus/coc-native": patch
---

Installing Codex or Claude from Settings no longer needs npm when coc-server runs the install: it downloads the packages from the npm registry (`npm_config_registry`, else the public one), checks each against its published sha512 hash and puts it where npm would. A failed download, a wrong hash or a version it cannot resolve fails the install with the reason.
