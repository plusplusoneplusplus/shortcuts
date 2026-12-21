---
"@plusplusoneplusplus/coc-native": patch
---

An incremental `build:native` no longer drops coc-base's declarations (ErrorCode, the path helpers) from the generated bindings: coc-base now recompiles when napi-rs starts a new type-def cache.
