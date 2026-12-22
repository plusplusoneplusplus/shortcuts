---
"@plusplusoneplusplus/coc-native": minor
"@plusplusoneplusplus/forge": major
"@plusplusoneplusplus/coc": patch
---

The queue and task-group stores now map rows to tasks, pause markers, repo states, group records and child links in Rust, and workspace IDs are computed in Rust. `SqliteTaskGroupStore`, its record types, `CHAT_FOLDER_GROUP_TYPE` and `computeWorkspaceId` move from forge to coc-native; forge drops `SqliteQueueStoreOptions`, `TASK_GROUP_STATUSES`, `isTaskGroupStatus` and the unused workspace-id helpers. Behaviour is unchanged.
