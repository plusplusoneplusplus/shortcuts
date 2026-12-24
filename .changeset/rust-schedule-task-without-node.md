---
"@plusplusoneplusplus/coc-native": patch
---

coc-server without Node now queues a schedule run's task itself. A run that continues its chat fails with a clear error until follow-up turns run without Node.
