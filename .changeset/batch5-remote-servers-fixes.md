---
"@plusplusoneplusplus/coc": patch
"@plusplusoneplusplus/coc-native": patch
---

The SSH check in Add server ends its own `ssh`, so the server added next can forward its port. coc-server leaves a browser's preflight for its own services to Node, so another server's dashboard can read them. New conformance test for the event channel kept by coc-server.
