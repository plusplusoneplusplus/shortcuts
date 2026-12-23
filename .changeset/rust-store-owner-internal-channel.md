---
"@plusplusoneplusplus/coc-native": minor
"@plusplusoneplusplus/coc": patch
---

Groundwork for moving stores into the Rust front: a per-store owner switch (`COC_STORE_OWNER_<ID>=node|server`, every store stays `node`) that stops Node from opening a store `coc-server` owns, and an authenticated loopback channel from the Node server to `coc-server` (`internalChannel()`, only `ping` for now). Nothing changes by default.
