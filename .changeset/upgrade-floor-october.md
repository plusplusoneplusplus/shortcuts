---
"@plusplusoneplusplus/coc": minor
"@plusplusoneplusplus/coc-client": minor
---

Drop upgrade paths for data older than 1 October 2026: the JSON-to-SQLite process and workspace migrations, the path-only workspace ID migration, the `.vscode/tasks/` move, the task-group and commit-chat backfills, and the admin "Migrate to SQLite" and "Import History from Directory" tools with their `/api/admin/storage/*` routes and client methods. Open older data once with v3.5.59 before upgrading.
