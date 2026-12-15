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

**Usage-limit auto-retry.** `agent-providers/usage-limit-retry.ts` (`UsageLimitRetryService`, wired in `routes/index.ts` through the store's `onProcessChange` chain) turns a chat failure whose error matches `isUsageLimitError` (coc-client `usage-limit.ts`, shared with the dashboard's restart highlight) into a `usage-retry_<id>` wakeup with the prompt `USAGE_LIMIT_RETRY_PROMPT`. Reset time: the error text (`parseUsageLimitResetAt`), else the provider's exhausted quota window (`getExhaustedQuotaResetAt` on a forced quota-cache refresh), plus 1–2 min grace; with neither it backs off 15 min doubling to 4 h. The plan is `metadata.usageLimitRetry` (coc-client `UsageLimitRetryState`: provider, failedAt, firesAt, resetsAt?, resetSource, attempt, wakeupId); the failed turn's `endTime` dedupes change events. There is no retry cap: another limit failure reschedules on the same provider; success, a different error, or a turn the user starts before `firesAt` clears it. Live setting `chat.usageLimitAutoRetry` (default on); needs `cron.enabled`. `ChatService.RetryNow` re-arms with zero delay; `UpdateChat` mask `usage_limit` (unset) cancels (FailedPrecondition when none is pending). The dashboard shows the plan as `UsageLimitRetryBanner` under the conversation (Retry now, Cancel), as a Schedules row in the chat's Automation tab, and tags the retry turn `auto-retry` (wakeup id prefix `usage-retry_`).

**Restart recovery.** `createCronInfrastructure` constructs the `WakeupStore` + `WakeupExecutor`, prunes terminal rows older than `WAKEUP_RETENTION_MS` (7 days), then calls `wakeupExecutor.armAll()`, re-arming every pending wakeup from its persisted `firesAt`; overdue ones fire immediately. State changes broadcast via optional `wakeup-scheduled|fired|failed|cancelled` WebSocket events.

**Restart intent.** A provider child shares the server's process group, so an update or supervisor SIGTERM can fail its turn (Claude exits 143) while the server is still closing; that failure is saved before exit and the orphan sweep (running rows only) misses it. `processes/restart-intent.ts` closes the gap: `ServerService.RestartServer` and `server.close()` first write `<dataDir>/restart-intent.json` synchronously (time, pid, and each running queue run: process id, task id, workspace, provider; tasks failed in the last 5 s too; one entry per chat; an unconsumed intent is merged). After the sweep, startup `classifyRestartIntent` marks a listed run restart-interrupted only when it is `failed` and ended from 5 s before the intent to 15 s after (later only with a termination error); its error becomes `Interrupted by server restart (<provider error>)` and it joins the sweep's ids for restart resume. Cancelled, completed, queued, deleted, archived, moved-workspace and removed-sandbox runs, and real provider failures, are left alone. The intent file is removed only after `scheduleInterrupted` finishes; a repeat startup re-classifies idempotently and keeps one pending wakeup. Sandbox listings carry `SandboxChat.restartResumeAt` while a resume is pending, and project thread reports wait for the resumed run instead of reporting the cut-off run as failed.

`RestartResumeService` owns `metadata.restartResume` for startup-interrupted turns. The process-change callback chain survives WebSocket setup; completion and cancellation clear recovery, including saved markers reconciled at startup. Before dispatching `restart-resume_*`, `WakeupExecutor` checks that the process is failed and its pending recovery still names that wakeup. Superseded and completed recoveries cancel without sending a turn. The dashboard also gates pending recovery by current process status.

## Follow-Up Mode Resolution

`resolveFollowUpMode(store, processId, explicit?)` in `executors/follow-up-mode.ts` is the single source of truth for the mode a follow-up runs in. Every enqueue site — cron ticks, wakeup timer, requeue, and `POST /api/processes/:id/message` — calls it and sets `payload.mode`. Resolution order is explicit > `process.metadata.mode` > `'ask'`, except that a terminal persisted mode (`isTerminalChatMode`, today only `sentinel`) wins over an explicit mode and logs a warning: sentinel keeps its workflow identity in `metadata.mode`, so a per-turn switch would silently turn the dispatcher into an ordinary chat. `validateAndParseTask` defaults `payload.mode` to `autopilot` only for new chats (no `processId`). `FollowUpExecutor.executeFollowUp` requires `mode` and logs a fail-loud warning plus defaults to `'ask'` if it is missing.

## API

Crons are a chat's own automations on `AutomationService` (`rpc/chat-automations.ts` over `cron/cron-ops.ts`); the REST routes are gone. A cron is an `Automation` with `chat_id` set, one `interval` trigger, id `encodeAutomationId(workspaceId, 'chat-cron:<cronId>')`.

- `ListAutomations{ chat_id }` lists one chat's; `include_chats` adds chats' automations to a project/repo/server list.
- `UpdateAutomation` with mask `state` pauses (`PAUSED`, reason `user-paused`) or resumes (`ACTIVE`; past `expiresAt` it becomes expired and fails `FailedPrecondition`).
- `DeleteAutomation` cancels (soft: stays listed as `STOPPED`, reason `cancelled`). Run is refused.

Dashboard: `api/chatAutomations.ts` `cronsApi(client)` keeps the old `CronEntry` shapes.

Wakeups the agent scheduled (`scheduleWakeup`) are chat automations too: id `chat-wakeup:<wakeupId>`, one `once` trigger (`fires_at`), only `pending` ones listed (`ACTIVE`). `DeleteAutomation` cancels (disarms the timer, row becomes `cancelled`); state updates are refused. CoC's own wakeups (`usage-retry_*`, `restart-resume_*`) and rows without a `workspaceId` are left out. Dashboard: `wakeupsApi(client)`; the Projects look's Scheduled page lists them with chat loops under "From chats".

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

Crons are separate from the schedule subsystem. Crons, wakeups, triggers and schedules all run on the server-wide `BackgroundScheduler` (job ids `cron:<id>`, `wakeup:<id>`, `trigger:<id>`, `schedule:<repoId,scheduleId>`). Crons have their own type (`CronEntry`), persistence (`crons` table), executor, and API surface (chat automations vs schedules). Schedules are saved prompts that create new processes when their cron, API trigger or Run now fires; crons are interval-based recurring follow-ups inside an existing conversation.
