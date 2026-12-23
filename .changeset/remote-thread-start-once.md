---
"@plusplusoneplusplus/coc": patch
"@plusplusoneplusplus/coc-native": patch
---

A thread started on another CoC server starts exactly once, also when the connection drops or either server stops halfway. The thread is kept while its server does not answer, and CoC says so when it cannot find out whether it started. A thread whose sandbox is deleted while it is being prepared fails at once instead of after an hour.
