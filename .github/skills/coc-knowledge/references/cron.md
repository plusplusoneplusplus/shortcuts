# Cron Subsystem

Recurring follow-up messages within a conversation: the AI schedules itself to revisit a task on a cadence without human intervention.

**Feature flag:** `cron.enabled` in `~/.coc/config.yaml` (default `false`). See [Feature gating](#feature-gating).

## Concepts

| Concept | Description |
|---------|-------------|
| **Cron** | A recurring timer that sends follow-up messages into the same conversation (`processId`) at a fixed interval until cancelled, expired, or auto-paused. |
| **Wakeup** | A one-shot delayed follow-up — fires once after a delay, then terminal. |
| **Tick** | One firing of a cron; enqueues a follow-up task via `TaskQueueManager`. |

## Architecture

```
llm-tools/cron-tools.ts — cron (create · cancel · list) · scheduleWakeup
   │ creates/cancels entries
CronStore (cron/cron-store.ts) — `crons` table in processes.db
   prepared statements; MAX_ACTIVE_CRONS=50 enforced on insert
   │
CronExecutor (cron/cron-executor.ts) — arms timers, and on tick checks TTL,
   circuit breakers, process status, inflight guard → TaskQueueManager
   │
BackgroundScheduler (schedule/background-scheduler.ts)
   server-wide job scheduler; cron ticks are `cron:<id>` jobs, trigger ticks
   `trigger:<id>` jobs (via PeriodicEntryScheduler); shut down once on close
```

## Source Files

| File | Description |
|------|-------------|
| `packages/coc/src/server/cron/cron-types.ts` | `CronEntry`, `CronStatus`, `CronChangeEvent`, constants |
| `packages/coc/src/server/cron/cron-store.ts` | SQLite persistence (CRUD, `ensureTable`, prepared statements) |
| `packages/coc/src/server/cron/cron-executor.ts` | Timer lifecycle, tick handler, circuit breakers, shutdown |
| `packages/coc/src/server/cron/cron-handler.ts` | REST routes (workspace-scoped and server-wide) |
| `packages/coc/src/server/cron/wakeup-types.ts` | `WakeupEntry`, `WakeupStatus`, `WakeupChangeEvent`, retention constant |
| `packages/coc/src/server/cron/wakeup-store.ts` | Wakeup persistence (CRUD, `markFired`/`markFailed`/`cancel`, prune) |
| `packages/coc/src/server/cron/wakeup-executor.ts` | Wakeup arm/fire lifecycle, startup re-arm, overdue immediate fire, terminal marking |
| `packages/coc/src/server/cron/enqueue-wakeup.ts` | `createEnqueueWakeup` command — persists a pending record, then arms it |
| `packages/coc/src/server/llm-tools/cron-tools.ts` | LLM tool factories (`cron`, `scheduleWakeup`), `parseDuration()` |
| `packages/forge/resources/bundled-skills/cron/SKILL.md` | Bundled `/cron` skill — interval parsing, mode selection, user confirmation |
| `.../coc-dashboard/src/react/features/chat/CronBadge.tsx` | Header badge: non-cancelled cron count |
| `.../coc-dashboard/src/react/features/chat/CronManagementPanel.tsx` | List/pause/resume/cancel panel |

## Data Model

### CronEntry

```typescript
interface CronEntry {
    id: string;                  // e.g. "cron_a1b2c3d4e5f6"
    processId: string;           // conversation this cron fires into
    description: string;
    intervalMs: number;
    status: CronStatus;          // 'active' | 'paused' | 'cancelled' | 'expired'
    createdAt: string;           // ISO
    lastTickAt: string | null;
    nextTickAt: string | null;   // null if not active
    tickCount: number;
    consecutiveFailures: number; // resets on success
    expiresAt: string;           // TTL expiry (default 3 days)
    pausedReason: string | null;
    prompt: string;              // follow-up message sent each tick
    model: string | null;        // optional model override
}
```

`crons` table in `processes.db`, created by forge's `initializeDatabase`: columns `id` PK, `process_id`, `description`, `interval_ms`, `status`, `created_at`, `last_tick_at`, `next_tick_at`, `tick_count`, `consecutive_failures`, `expires_at`, `paused_reason`, `prompt`, `model`; indexes `idx_crons_process_id`, `idx_crons_status`. Schema migration **V26** renames a `loops` table to `crons` and re-creates the indexes under `idx_crons_*`.

### WakeupEntry (durable one-shot)

Wakeups are the one-shot, durable counterpart to crons. They share the `processes.db` handle and the `BackgroundScheduler` with crons but keep their own table, store, and executor, so no recurrence or failure-count policy leaks between the two.

```typescript
interface WakeupEntry {
    id: string;                  // e.g. "wakeup_a1b2c3d4e5f6"
    processId: string;
    prompt: string;
    model: string | null;
    status: WakeupStatus;        // 'pending' | 'fired' | 'failed' | 'cancelled'
    createdAt: string;           // ISO
    firesAt: string;             // absolute ISO fire time
    firedAt: string | null;      // terminal transition time (fired/failed)
    failureReason: string | null;// message when status === 'failed'
    workspaceId?: string;        // persisted at creation
}
```

`wakeups` table: `id` PK, `process_id`, `prompt`, `model`, `status`, `created_at`, `fires_at`, `fired_at`, `failure_reason`, `workspace_id`; indexes `idx_wakeups_process_id`, `idx_wakeups_status`, `idx_wakeups_workspace_id`.

## LLM Tools

### `scheduleWakeup` (available whenever `cron.enabled`)

One-shot delayed follow-up, registered in `LLM_TOOL_REGISTRY`. **Durable:** `createEnqueueWakeup` inserts a pending `WakeupEntry` (absolute `firesAt`) **before** arming the timer, so a restart re-arms it from the store. The returned `wakeupId`/`firesAt` are the persisted values.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `prompt` | `string` | ✅ | Follow-up prompt |
| `delay` | `string \| number` | ✅ | `"5s"`, `"30s"`, `"5m"`, `"1h"`, or ms. Min 1s |
| `model` | `string` | ❌ | Model override |

### `cron` (skill-gated — requires the `/cron` skill)

A single merged tool from `createCronTool()`, dispatched by a required `action`. Missing per-action fields return an error naming the required parameters.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `action` | `string` | ✅ | `"create"`, `"cancel"`, or `"list"` |
| `description` | `string` | create | Human-readable purpose |
| `interval` | `string \| number` | create | Min 10s. First tick fires after one full interval |
| `prompt` | `string` | create | Follow-up sent each tick |
| `model` | `string` | ❌ | create: model override |
| `ttl` | `string` | ❌ | create: e.g. `"3d"`, `"12h"`. Default 3 days |
| `cronId` | `string` | cancel | Cron to cancel |
| `status` | `string` | ❌ | list: filter by `CronStatus` |

`parseDuration()` accepts `"30s"`/`"5sec"`/`"2seconds"`, `"5m"`/`"5min"`/`"5minutes"`, `"2h"`/`"2hr"`/`"2hours"`, `"1d"`/`"1day"`, decimals (`"1.5h"`), and raw numbers as milliseconds.

## Circuit Breakers & Safety Limits

| Limit | Value | Behavior |
|-------|-------|----------|
| Max consecutive failures | 3 | Cron auto-pauses with reason |
| Default TTL | 3 days | Cron expires |
| Max consecutive wakeups/process | 100 | Cron auto-pauses (resets on a manual user message) |
| Max active crons/server | 50 | Insert rejected |
| Min cron interval | 10 seconds | Create rejected |
| Min wakeup delay | 1 second | Create rejected |

## Tick Execution Flow

1. The `BackgroundScheduler` fires the `cron:<id>` job; `CronExecutor.onTick(cronId)` runs.
2. Guards, in order: status must be `active`; load the bound process; TTL check (expire if past `expiresAt`); per-process wakeup limit (100); concurrency guard (skip if the process has an in-flight tick); process status (auto-pause if `cancelled`/`failed`, skip if `running`).
3. Enqueue the follow-up via `TaskQueueManager` with `turnSource: { source: 'cron', cronId }`.
4. `ProcessLifecycleRunner` invokes the `onCronTickComplete(cronId, success)` lifecycle option once a cron-originated follow-up (`context.source === 'cron'` with a string `context.cronId`) finishes. The queue-executor-bridge routes it to `CronExecutor.onTickComplete()`, which advances `tickCount`/`lastTickAt`, resets `consecutiveFailures` on success (auto-pausing at the threshold on failure), clears the in-flight guard, and re-arms the next timer. Bookkeeping errors are logged but never mask the follow-up's own result.

## Wakeup Execution Flow

Wakeups bypass the queue/tick-completion path; `WakeupExecutor` owns them end to end.

1. `createEnqueueWakeup` inserts a `pending` entry, then calls `WakeupExecutor.arm()`.
2. `arm()` registers a one-shot timer keyed `wakeup:<id>` on the shared `BackgroundScheduler`, with delay `firesAt - now` clamped to `0` for overdue values. The key is not owned by the per-turn executor session, so a wakeup scheduled mid-turn survives turn-end teardown.
3. On fire, `resolveFollowUpMode` runs and `executeFollowUp` is invoked directly (bridge) with `turnSource: { source: 'wakeup', wakeupId }`.
4. Terminal marking: success → `markFired`; a thrown error → `markFailed` with the message persisted in `failure_reason`, plus a structured `logger.error`. Wakeups never recur.

**Usage-limit auto-retry.** `agent-providers/usage-limit-retry.ts` (`UsageLimitRetryService`, wired in `routes/index.ts` through the store's `onProcessChange` chain) turns a chat failure whose error matches `isUsageLimitError` (coc-client `usage-limit.ts`, shared with the dashboard's restart highlight) into a `usage-retry_<id>` wakeup with the prompt `USAGE_LIMIT_RETRY_PROMPT`. Reset time: the error text (`parseUsageLimitResetAt`), else the provider's exhausted quota window (`getExhaustedQuotaResetAt` on a forced quota-cache refresh), plus 1–2 min grace; with neither it backs off 15 min doubling to 4 h. The plan is `metadata.usageLimitRetry` (coc-client `UsageLimitRetryState`: provider, failedAt, firesAt, resetsAt?, resetSource, attempt, wakeupId); the failed turn's `endTime` dedupes change events. There is no retry cap: another limit failure reschedules on the same provider; success, a different error, or a turn the user starts before `firesAt` clears it. Live setting `chat.usageLimitAutoRetry` (default on); needs `cron.enabled`. `POST /api/processes/:id/usage-limit-retry/now` re-arms with zero delay; `DELETE /api/processes/:id/usage-limit-retry` cancels (both `404` when none is pending). The dashboard shows the plan as `UsageLimitRetryBanner` under the conversation (Retry now, Cancel), as a Schedules row in the chat's Automation tab, and tags the retry turn `auto-retry` (wakeup id prefix `usage-retry_`).

**Restart recovery.** `createCronInfrastructure` constructs the `WakeupStore` + `WakeupExecutor`, prunes terminal rows older than `WAKEUP_RETENTION_MS` (7 days), then calls `wakeupExecutor.armAll()`, re-arming every pending wakeup from its persisted `firesAt`; overdue ones fire immediately. State changes broadcast via optional `wakeup-scheduled|fired|failed|cancelled` WebSocket events.

## Follow-Up Mode Resolution

`resolveFollowUpMode(store, processId, explicit?)` in `executors/follow-up-mode.ts` is the single source of truth for the mode a follow-up runs in. Every enqueue site — cron ticks, wakeup timer, requeue, and `POST /api/processes/:id/message` — calls it and sets `payload.mode`. Resolution order is explicit > `process.metadata.mode` > `'ask'`, except that a terminal persisted mode (`isTerminalChatMode`, today only `sentinel`) wins over an explicit mode and logs a warning: sentinel keeps its workflow identity in `metadata.mode`, so a per-turn switch would silently turn the dispatcher into an ordinary chat. `validateAndParseTask` defaults `payload.mode` to `autopilot` only for new chats (no `processId`). `FollowUpExecutor.executeFollowUp` requires `mode` and logs a fail-loud warning plus defaults to `'ask'` if it is missing.

## REST API

Workspace-scoped:

- `GET /api/workspaces/:id/crons` — list for workspace
- `GET /api/workspaces/:id/crons/:cronId` — single cron
- `PATCH /api/workspaces/:id/crons/:cronId` — update `description`, `prompt`, `intervalMs`, `model`
- `DELETE /api/workspaces/:id/crons/:cronId` — cancel & soft-delete
- `POST /api/workspaces/:id/crons/:cronId/pause` — body `{ reason? }`
- `POST /api/workspaces/:id/crons/:cronId/resume`

Server-wide (unscoped by design): `GET /api/crons`, `GET /api/crons/:cronId`.

**Workspace ownership boundary:** every item-level route resolves the cron via `resolveCronForWorkspace` (in `cron-handler.ts`, shared logging in `shared/automation-scope.ts`), which returns the record only when its `workspaceId` matches the route workspace — a cron from another workspace is a non-enumerating `404` with a structured server-side warning. Rows without a persisted `workspaceId` derive ownership from their process via the context `resolveWorkspaceId(processId)` resolver and are backfilled on first match.

## Dashboard Integration

`CronBadge` and `CronManagementPanel` render only when `cronEnabled`; the panel exposes next-tick time, counts and lifecycle controls. `ConversationTurnBubble` reads `ConversationTurn.turnSource` and distinguishes `cron`, `wakeup` and `trigger`, with the matching source ID in its tooltip. The `/cron` slash command auto-installs the `/cron` skill and activates cron tools for the session.

Automated follow-ups create their user turn in `FollowUpExecutor` only when upstream persistence has not occurred. The lifecycle runner passes `userTurnPersisted` after receipt reconciliation or deferred-message promotion. Pending-message drain carries a stable `relayRequestId` (the original receipt or `pending:<messageId>`) on both the saved turn and queued payload, so execution and retries reuse that turn without comparing message text.

## Server Lifecycle

- **Startup:** if `cron.enabled`, `CronStore` and `CronExecutor` are constructed and every active timer is restored. Before re-arming — or directly on the shared SQLite DB when cron is disabled — `cancelLegacySentinelScanCrons` (`cron/legacy-sentinel-crons.ts`) cancels any live cron described `Sentinel workspace scan` left by the retired Sentinel scanner and logs the count once.
- **Shutdown:** `executor.shutdownAll()` disarms in-memory timers without changing persisted state. Active crons stay `active` and re-arm on next startup from `nextTickAt`; overdue ticks fire immediately.
- **Config toggle:** `cron.enabled` is editable at runtime via `PUT /api/admin/config`, but infrastructure is constructed only at startup, so a restart is required for the change to take effect.

## Feature Gating

When `cron.enabled = false`: cron REST routes are not registered, `scheduleWakeup` is filtered out of `LLM_TOOL_REGISTRY` by `getEffectiveLlmToolRegistry()`, the `/cron` skill is not in the default auto-install list and its slash command is hidden from autocomplete, and `CronBadge`/`CronManagementPanel` are hidden.

## Relationship to Schedules

Crons are separate from the schedule subsystem. Crons, wakeups, triggers, schedules, Coda and Refrains all run on the server-wide `BackgroundScheduler` (job ids `cron:<id>`, `wakeup:<id>`, `trigger:<id>`, `schedule:<repoId,scheduleId>`, `coda:<owner>`, `refrain:<owner,id>`). Crons have their own type (`CronEntry`), persistence (`crons` table), executor, and routes (`/crons` vs `/schedules`). Schedules are saved prompts that create new processes when their cron, API trigger or Run now fires; crons are interval-based recurring follow-ups inside an existing conversation.

### Sentinel Coda schedules

`sentinel-coda/scrubber-scheduler.ts` uses the shared `BackgroundScheduler` and cron-expression
utilities for one `coda:` job per `(workspaceId, processId)`. Config is disabled by default,
revision-checked in the ledger's native database and requires the Coda flag (`features.sentinelTodoScrubber`).
Startup arms future ticks after interrupted-run recovery, without catch-up. Config/run
changes refresh timers; live flag changes and owner removal invalidate pending checks.
Each tick proves the workspace and Sentinel owner, then delegates to `CodaRunService`
for queued read-only execution and overlap/unchanged skip records.

Scheduled admission rechecks live gates after snapshot reads. Three consecutive failed
or timed-out runs pause config and disarm its timer; saving config resumes it. Owner
validation failures disarm timers, and shutdown invalidates asynchronous checks and
clears timers without changing persisted config. Distant cron dates are armed in steps by the
scheduler rather than firing early.

### Sentinel Refrain schedules

`sentinel-refrains/job-scheduler.ts` uses the shared `BackgroundScheduler`, `nextCronTime` and
`validateScrubCron` for owner/refrain timers. Both live Sentinel/refrain gates must be on.
Schedules use server local time and arm future dates without catch-up. Each tick
re-arms independently of completion; an active refrain records a skipped overlap.
Ticks call `SentinelRefrainService.tick`; a gated job checks overlap and its paused
gate before running the gate script (its overlap skip never claims a run), then records `gate-empty` or starts a run with
the result inline (see [gate runtime](server-architecture.md#sentinel-job-gate-runtime)).
A fired tick's liveness is scoped to its own job (jobs flag on, scheduler not disposed,
same revision, still enabled with the same cron), so `refreshAll()` and other jobs'
changes never cancel an in-flight gate. Saving a non-empty result and claiming its run
happen in one synchronous step, so the result always starts a run or leaves a run record.
Multiple selected minutes are rejected even for dates beyond the validation horizon.

`SentinelRefrainService` queues each run at low priority into one persistent Ask/Autopilot
chat, with a fresh read-only snapshot path. Terminal events settle the run record
only; results stay in the job chat and nothing is queued for the Sentinel. Job turns
have no timeouts or retries; failure does not pause the schedule. Restart interrupts
active runs and cancels handback tasks left by older servers without delivering them.
Live gate/owner removal revokes timers and admitted work;
shutdown stops timers and drains asynchronous admission.
