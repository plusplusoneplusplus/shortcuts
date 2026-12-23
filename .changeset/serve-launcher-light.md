---
"@plusplusoneplusplus/coc": patch
"@plusplusoneplusplus/coc-native": patch
---

`coc serve` with `COC_SERVE_RUST_FRONT=1` keeps far less memory while it waits beside coc-server: the launcher no longer loads the whole CLI or the native addon (about 155 MB resident before, 55 MB after, on Linux x64; a bare Node is 41 MB). A short-lived helper resolves the address from the flags and the config file as before, so options, log lines and exit codes are unchanged. coc-native exports `findCocServerBinary` from a new `@plusplusoneplusplus/coc-native/coc-server` subpath that does not load the addon.
