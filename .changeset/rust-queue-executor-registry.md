---
"@plusplusoneplusplus/coc-native": minor
"@plusplusoneplusplus/forge": major
"@plusplusoneplusplus/coc": patch
---

The queue executor's concurrency slots, cancel marks and retry, timeout and pause-marker rules, and the repository queue registry's keys, run in Rust (`NativeQueueExecutorState`, `NativeRepoQueueKeys`). forge drops its unused `ConcurrencyLimiter`, `SimpleTaskExecutor`, `createSimpleTaskExecutor`, `isFollowPromptPayload`, `comparePriority`, `PRIORITY_VALUES`, `DEFAULT_EXECUTOR_OPTIONS`, `DEFAULT_QUEUE_MANAGER_OPTIONS` and `MAX_TASK_DELAY_MINUTES` exports. Queue behaviour is unchanged.
