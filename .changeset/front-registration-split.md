---
"@plusplusoneplusplus/coc": patch
"@plusplusoneplusplus/coc-native": patch
---

coc-server's services name their stores in their own files (`pub const STORES`), Node queries get a generic typed helper (`rpc::query_as`), and coc's events and queries for coc-server are registered per area in `front-registrations.ts`, so parallel service changes no longer edit the same lines. No change in behaviour.
