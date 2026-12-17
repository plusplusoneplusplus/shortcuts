# Notes Sync

### Scope and configuration

The server creates a `SyncEngine` for `my_work`. It synchronizes managed notes
with a user-provided Git remote. `PerRepoPreferences.sync` stores `gitRemote`
and `intervalMinutes`; an empty remote disables sync. The default interval is
30 minutes (`sync-constants.ts`). Preference live effects reconfigure the engine
and report failures without rolling back saved settings.

The managed notes root is `repos/<workspaceId>/notes/` under the data directory;
the Git mirror is `sync/my-work/`. SSH keys or Git credential helpers supply
authentication. The engine does not manage credentials.

### Ownership

Paths below are relative to `packages/coc/src/server/sync/`.
The [sync instructions](../../../../packages/coc/src/server/sync/AGENTS.md)
define transaction ordering and targeted tests.

| Module | Responsibility |
|--------|----------------|
| `sync-engine.ts` | Lifecycle facade, live status and cross-process lock |
| `sync-transaction.ts` | Ordered steady-state tick and initial reconcile |
| `sync-git.ts` | Git operations through Forge, ref validation and unmerged-index conflict detection |
| `sync-mirror.ts` | Snapshot trees and apply native `planSyncMirror` decisions |
| `sync-reconcile.ts` | Native union-merge planning, marker persistence, application and summaries |
| `sync-conflict.ts` | AI/simple/keep-remote resolution and audit reports |
| `sync-scheduler.ts`, `sync-lock.ts` | Backoff/generation guards and stale-PID lock recovery |
| `sync-types.ts`, `sync-constants.ts` | Status/report types and lightweight defaults |
| `notes-mirror-ops.ts` | My Work status and sync-now operations for GitService |

### API and dashboard

`GitService.GetStatus` with `repo_id: "my_work"` and `notes_mirror: true`
returns mirror status. `GitService.Run` with `sync_notes_mirror` triggers sync
and returns the updated mirror. Other workspaces receive `NOT_FOUND`;
an unconfigured sync receives `FAILED_PRECONDITION`.
See `packages/coc-api/proto/coc/v1/git.proto` and `rpc/git-service.ts`.

`SyncSettingsSection.tsx` reads/writes workspace settings through the settings
API and reads mirror status through GitService. The wire `NotesMirror` message
is generated from the proto; `sync-types.ts` owns the engine's internal types.

### Steady-state transaction

The runner verifies or clones the Git mirror, reads the baseline, and checks
whether initial reconciliation is required **before** copying local files.
It stages changed files, commits when needed, pulls, resolves conflicts, pushes,
then copies the mirror back. A successful push permits recording a baseline.
An idle tick skips commit/pull/push but still copies back.

Mirror deletion in either direction requires a baseline. Before first shared
history, an absent local file can mean the device has not received it yet.
Inbound copying preserves entries changed at or after the tick's start.
Copies skip unchanged content and protect `.git` and `.lock`.
Native planning is required; native-load errors remain visible.

### Initial reconcile

Reconcile runs for local notes plus a populated remote without a baseline, or
when pull encounters unrelated histories. It reads remote bytes from Git
objects, plans a union, and applies the merged tree without deleting either
side. Text collisions use the conflict resolver; binary conflicts retain a
separate local variant.

The merged commit descends from the remote tip. A `sync-backup/<stamp>` tag
preserves that tip and is pushed before the branch. Copy-back and the reconcile
marker follow a successful push. Failure leaves reconciliation retryable.
An ordinary first push to an empty remote records a baseline without a
reconcile report.

### Status and audit records

`lastError` means the tick failed. `pushPending` and `lastPushError` mean local
sync completed but its push needs retry; a later successful push clears them.
`reconcileInProgress` distinguishes the union merge from a normal tick.

`reconcileReport` persists with the baseline marker and records counts,
combined notes, binary variants, backup tag and merged commit.
`lastResolution` persists in `.git/coc-last-resolution.json` and lists each
conflicted path's `ai`, `simple` or lossy `keptRemoteFallback` strategy.
Resolution commits carry the same audit information. Idle ticks retain reports;
a newer conflict resolution replaces `lastResolution`.

### Scheduling and shutdown

`SyncScheduler` re-arms a timeout after each tick. Success resets the interval;
failure doubles it up to `MAX_SYNC_BACKOFF_MINUTES` (30 minutes).
Start/stop generations prevent an in-flight tick from rearming a retired
schedule. Startup begins sync without blocking the listener; shutdown stops
the engines.
