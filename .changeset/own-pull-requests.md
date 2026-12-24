---
"@plusplusoneplusplus/coc": patch
"@plusplusoneplusplus/coc-native": patch
---

A coc-server that runs without Node (off by default) lets agents open pull requests, from a repo and from a sandbox, and ask the small decision model with `system_one`. A chat's turn no longer fails when two parts of CoC save the same settings or status file at the same moment.
