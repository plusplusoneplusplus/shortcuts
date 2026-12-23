---
"@plusplusoneplusplus/coc-native": patch
"@plusplusoneplusplus/coc": patch
---

The Rust front can answer the Admin sandbox overview (`SandboxService.ListSandboxes`) from the chat database, off by default (`COC_SERVICE_OWNER_SANDBOX_SERVICE`, with `COC_STORE_OWNER_SQLITE=server`). Node answers what only it knows through the new `sandbox-context` query.
