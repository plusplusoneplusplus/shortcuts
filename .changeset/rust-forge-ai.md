---
'@plusplusoneplusplus/coc-native': minor
'@plusplusoneplusplus/forge': major
'@plusplusoneplusplus/coc': patch
---

Turn performance aggregation (admin TTFT / TPS stats) and steering cut placement in chat replies now run in Rust in coc-native. Forge no longer exports `aggregateTurnPerformance`, `isTurnPerformanceGroupBy`, `TURN_PERFORMANCE_GROUP_BY_VALUES`, `deferSteeringCuts` or the turn performance types; import them from `@plusplusoneplusplus/coc-native`.
