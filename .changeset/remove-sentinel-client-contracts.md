---
"@plusplusoneplusplus/coc-client": major
"@plusplusoneplusplus/coc": patch
---

Remove the Sentinel To-do, Coda and Refrains client APIs (`client.sentinelTodos`, their contracts, status/reference helpers and deprecated aliases) and the Sentinel rule methods on `TriggersClient`; their server routes were already gone. `TriggersClient.list` no longer takes `includeSentinel`, and the server ignores `?include=sentinel`. `parsePullRequestUrl` now returns the trigger `PrIdentity` shape.
