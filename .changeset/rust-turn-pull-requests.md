---
"@plusplusoneplusplus/coc": patch
"@plusplusoneplusplus/coc-native": patch
---

When coc-server owns the steps after a chat's turn (`COC_STORE_OWNER_TURN_AFTER=server`), it now also binds the pull requests the chat opened to it, and watches a project thread's pull requests. It does this after every turn it ran, including a failed one, following `pullRequests.autoRepairProjectThreads`. Node no longer does either for those turns, and no longer writes their raw output file, which nothing reads.
