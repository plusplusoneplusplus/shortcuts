---
"@plusplusoneplusplus/coc": patch
"@plusplusoneplusplus/coc-native": patch
---

When coc-server starts the project threads in sandboxes (it owns the chat database, sandboxes, queue, remote servers and peer channel; off by default), it also lists the threads' sandboxes on other servers over the peer channel for `ListSandboxThreads`, purges a removed thread's sandbox there, and runs the report pass that hands finished runs, questions and pull request events back to the chat that started the thread. Node runs no report pass then; it passes on pushed changes and hands each run to the chat through its reporter.
