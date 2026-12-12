# Process Store

`ProcessStore` interface with one implementation, `SqliteProcessStore`.
Location: `packages/forge/src/` (`process-store.ts`, `sqlite-process-store.ts`).
Tests use `new SqliteProcessStore({ dbPath: ':memory:' })` (or a temp `.db`
file when they reopen the store); `createExecutionServer` defaults to the same
in-memory store when none is injected.

```typescript
import { createProcessStore } from 'packages/coc/src/config';
const store = createProcessStore(dataDir, backend?); // always SqliteProcessStore
```

## SqliteProcessStore

Single `processes.db` at `~/.coc/processes.db`. Schema version 42.

`SqliteProcessStore` opens the file through `NativeDatabase` from `coc-native`.
The schema definition and migration steps stay in TypeScript and run
through that synchronous handle. The CREATE statements hold the full schema;
only steps above `MIN_SUPPORTED_SCHEMA_VERSION` (39) remain, and an older or
unversioned database that already has a `processes` table fails startup with
`UnsupportedSchemaVersionError` before anything is written. Startup treats a missing or stale native addon
as a hard failure; the process store has no JavaScript SQLite fallback.
The process writer runs in WAL mode with `synchronous=NORMAL`, including when
opening existing process databases. Synchronous `run`, `get`, and `all`/`iterate`
reuse SQLite's bounded per-writer statement cache, with bindings cleared
between calls.

`getDatabase()` is part of the `ProcessStore` interface, so server code calls it
directly with no backend check. Mock stores in `packages/coc/test/helpers/` back it
with a lazily created in-memory database. It returns the shared `NativeDatabase` handle used by queue, cron,
wakeup, schedule, trigger, turn-performance, chat-binding, task-group, startup
repair, Sentinel to-do, and route stores. The admin database browser opens `processes.db` by path
through its own short-lived native handle so each request closes what it owns.

### Conversation search

`searchConversations` runs through a typed Rust `AsyncTask` on the SQLite read
pool, whose connections each cap SQLite's memory map at 64 MiB. Rust validates
`user_version` against the process schema, sanitizes FTS5
terms, and returns `<mark>` snippets (48 tokens) in BM25 rank order. Archived
processes and interrupted turns are excluded; other filters and pagination
retain the ProcessStore interface. The TypeScript wrapper maps native rows to
`ConversationSearchResult` and reports malformed FTS syntax as an empty result.

The repo-group chat feed reads the same `conversation_search` index with literal
AND-token matching and plain excerpts, including requested archives. It excludes
non-visible task definitions and internal Dream steps before projecting rows,
counts or snippets. Search paginates one globally activity-ordered sequence of
active and terminal matches, with owner/canonical identity ties and a cursor bound
to membership, filters and activity snapshots. Non-search views retain first-page
active rows/pins and history pagination. Group unread uses each
owner's existing seen map against eligible completed/failed, unarchived chats,
independently of list filters.
Active feed rows carry `queueTaskId` only when read from a queue snapshot.
Each owner's conversation-free process snapshot supplies durable activity for
represented queue rows, including follow-ups whose durable status is terminal.
The native history projection supplies parent and Ralph/task-group
presentation fields. Durable ownership qualifies parent links; recursive trees stay
owner-local and cross-owner delegation remains a link. Queue identity, status and
payload remain authoritative; unmatched rows retain queue timing. Durable activity
drives global search ordering and cursor invalidation.
Process-store-only rows retain canonical process identity without queue provenance.
Queued task/follow-up cancellation uses that task id, while process-only cancellation
uses the existing process endpoint with an exact owner workspace.

`getConversationTurns`, `getAllProcesses`, `getProcessSummaries`, and
`listRecentProcesses` use typed Rust read-pool tasks with the same schema check.
Forge maps returned SQLite rows into the existing date- and JSON-rich
ProcessStore shapes, including optional conversation/tool-call exclusions,
chat-folder membership, and internal bot control on summary entries. `getConversationTurns` serializes
ordered turn rows into JSON; `getAllProcesses` serializes process and turn rows
in bounded process-ID batches, appending each process's turns into one grouped
JSON buffer while preserving turn order. `getProcessSummaries`
serializes its count and page with chat-folder membership and control JSON in one read snapshot; `listRecentProcesses`
serializes its filtered page. The native TypeScript wrapper restores BLOB
buffers and non-finite REAL values in these JSON paths before exposing the
standard row shapes.

`upsertStreamingTurn` runs in an async Rust task under the writer mutex; Forge
emits its process-change event after the write completes. `appendConversationTurn`
uses a synchronous `NativeDatabase.transaction` because its turn factory and
optional process-update callback can re-enter the same database. The transaction
holds the writer through turn-index allocation, callback execution, updates,
and rollback.

### Bounded conversation history

Required `getProcessHistory(id, workspaceId?, options?)` returns `{process, page}`.
The process contains only the page's chronological turns; `page` carries `turns`,
`oldestTurnIndex`, `hasMore`, `totalTurns`, and `historyRevision`. An explicit workspace
must equal the persisted owner. Dependency-free `forge/history-paging`
defines `PAGE_TURNS=30`; Forge root re-exports it for server consumers. SPA imports
the pure subpath; coc-client relies on server defaults and caller-supplied limits.
Limits are integers from 1–200 and
the exclusive cursor is a non-negative safe integer. A leading assistant includes
its immediately preceding user, permitting one extra row. Empty pages have a null
oldest index and `hasMore=false`.

SQLite reads the process, total count, `LIMIT limit+1` rows, older-row existence,
and revision in one transaction, without full-history/native hydration. All stored
rows participate, including archived turns and tombstones, matching full process
reads; presentation owns visibility. `processes.history_revision` is private:
full process shapes and exports omit it. Triggers invalidate pages for settled
turn edits, removals, historical inserts, and completed compaction metadata,
including direct SQL writers and same-index SQL replacement attempts. Malformed
metadata JSON never fails a write; it simply counts as no compaction. Appends and streaming updates remain stable;
placeholder replacement compensates deletion increments in its write transaction.

File fixtures persist the counter in the file envelope. In-memory and mock stores
keep it outside process objects. They share page validation and boundary semantics;
their history mutation counters are monotonic, not exact SQL row-operation counts.

### Process-store benchmark

`npm run bench:process-search -w packages/forge -- --turns 50000` compares hydrated
AC-07 reads and writes against an optional local better-sqlite3 baseline. The
`--assert-p50` gate requires output-equivalent results, a 50k-turn fixture,
every workload at least as fast at p50, and an event-loop timer firing during
dense async search. The fixture includes a chat-folder membership, so both
summary readers resolve folder IDs. `--profile` measures direct `NativeDatabase`
read calls against Forge's hydrated reads with the same filters and result
counts to separate native/transport cost from Forge hydration.

### Tables

| Table | Purpose |
|-------|---------|
| `processes` | Process metadata, config, status, context-window totals/breakdown, `active_provider_session`, `pinned_at`, `archived`, `last_event_at`, `seen_at` |
| `conversation_turns` | Per-turn content, role, tool calls, `provider`, `segment_id`, `pinned_at`, `archived`, `deleted_at` |
| `conversation_search` | FTS5 index on `conversation_turns.content` with sync triggers |
| `queue_tasks` | Queue task persistence |
| `schedule_runs` | Schedule execution history |
| `commit_chat_bindings` | commitHash → taskId |
| `pull_request_chat_bindings` | prId → bare taskId (one chat per PR per canonical origin; the `workspace_id` column stores the origin key). Two writers: the dashboard on live detection, and `bind-detected-pull-requests.ts` when a task finishes |
| `work_item_chat_bindings` | workItemId → taskId (one chat per Work Item per canonical origin; `workspace_id` stores the origin key) |
| `task_groups` | Parent/child task-group registry: one row per hierarchical run/session or chat folder (type, title, normalized status, hidden flag, origin process, `parent_group_id`, extra JSON) |
| `task_group_members` | Child links per group: role (`generation`/`item`/`reduce`/`iteration`/`final-check`/`analyzer`/`critic`), task/process IDs, `itemKey`, `memberIndex` |

### Conversation tool inventory storage

`server/storage/conversation-tool-inventory-store.ts` owns an additive
`conversation_tool_inventory` table in the shared native database. Its process
foreign key cascades deletion; workspace authorization joins the current process
owner, preserving workspace re-keying. Inventory data stays outside process
metadata, transcripts, prompts and streaming payloads.

`beginTurn` atomically replaces the latest snapshot with pending and an opaque
turn identity. `record` captures once using compare-and-set; stale callbacks
cannot overwrite newer turns. `get` lazily returns unavailable, pending or
captured; `getForProcess` distinguishes absent/foreign processes from owned
conversations without captures through a transcript-free owner join.
SDK descriptor projection bounds snapshots to 1 MiB; metadata
validation and bounded reads surface malformed data and persistence failures.
Completed snapshots retain their captured provider/time independently of settings.

Server composition borrows `SqliteProcessStore.getDatabase()` and publishes
`getToolInventoryStore` through the shared executor runtime. `ChatBaseExecutor`
begins capture before initial-turn setup; `FollowUpExecutor` begins before
runtime/tool setup with the continuation's concrete provider. The common options
builder forwards `onToolInventory`; its callback writes under the exact persisted
owner and turn token, and stops accepting results on cancellation or settlement.
Pending/capture write errors follow ordinary turn failure handling.

The same composed store supplies `GET /api/processes/:id/tool-inventory`.
The route requires the owning workspace, handles queue-prefixed aliases locally,
and projects only display turn identity and safe snapshot fields. It returns 404
for absent/foreign processes and unavailable for owned historical chats without
captures. Retrieval never initializes providers or MCP servers. The framework-free
`coc-client` contract and cancellable `processes.getToolInventory` preserve explicit
pending, unavailable, partial and truncated states; callers select the owner client.

### Sentinel to-do store

`packages/coc/src/server/sentinel-todos/sentinel-todo-store.ts` owns additive
`sentinel_todo_ledgers`, `sentinel_todo_items`, `sentinel_todo_jobs`,
`sentinel_todo_references`, `sentinel_todo_dependencies`, `sentinel_todo_evidence`
and `sentinel_todo_evaluations` and `sentinel_todo_dependency_generations` tables in
the shared `processes.db`. Workspace and parent process keys isolate repos,
groups and chats; unique scoped idempotency keys and job identities make replays
safe. Transactions acquire the database writer before mutation reads and compare
ledger/item revisions. Item edits, terminal evidence and review acknowledgments
commit together. Reads use a consistent full-ledger snapshot; the 500-item creation
capacity is independent of the recent REST/tool/panel presentation budget: all
unarchived non-Done items are included, then recently updated Done items fill 50
slots; active counts above 50 stay complete. Archived history follows Done.
Paging and exact older-item reads never truncate stored records or graph evaluation.
Structured fields use JSON
inside SQLite; machine-local items are excluded from export/import and cleared
transactionally by the to-do wipe domain. `getJobModeProjections` batch-joins local
job links to compact process mode/owner metadata without transcripts. The service
checks the execution workspace and uses live first-turn queue mode only when the
process is absent. Remote ordinary/unknown modes stay omitted; Ralph session
identity stays Ralph. Mode-change invalidations target exact local linked owners
without advancing ledger/item revisions.

`references` combines owner-verified conversation attachments with typed external
`pr`/`email`/`teams`/`slack`/`link` display entries. Conversations retain their scoped table and
missing-kind compatibility; externals use additive item-column `external_references`
JSON defaulting to `[]`. Default-on live `features.sentinelTodoExternalReferences`
gates external projection and authoring. Create/update `externalReferences` replaces
only external entries; omission preserves, `[]` clears. `detachReference` removes one
conversation by exact server/workspace/process identity with item CAS; each commit
rewrites the item's reference rows so orders stay dense and unique. Validation canonicalizes
supported PRs and deduplicates safe URLs; Teams/Slack require supported HTTPS
message/channel links without content reads. Metadata never supplies output evidence,
execution/review authority, monitoring or fulfillment, and leaves user verdicts intact.

Startup drops the retired `sentinel_todo_tag_libraries` and
`sentinel_todo_tag_assignments` tables; categories replaced tags and their data is
not migrated.

The internal `setDependencies` command replaces ordered evidence selectors under
the item revision. A writer-reserved transaction validates same-ledger references,
self/duplicate edges, archival and reachability before committing edges and
revisions together. Execution targets do not affect graph ownership. Manual items
can participate without job authority; dependency edits preserve fulfillment and
user-verdict bookkeeping. Old records read with empty `dependsOn` arrays.
Dependency authoring shares the owner-validated service through PUT
`.../items/:itemId/dependencies` and the Sentinel `set_dependencies` tool, gated by
default-on `features.sentinelTodoDependencies`. Native
tracked admission checks readiness while Sentinel follows ordinary user authorization.
Graph and evidence rows are machine-local and cleared with the ledger wipe.
Evidence receipts carry actor, receipt ID, recording item revision, timestamp and exact PR output binding
or phase/reference/SHA-256 artifact acceptance. Rebinding/reacceptance advances
item and ledger revisions without changing fulfillment. Artifact receipts pin the
prerequisite's local target workspace, defaulting to the parent. Relative references
use its checkout; exact absolute references also permit its existing managed
notes/tasks/outputs roots via `getRepoDataPath`. Foreign roots and remote content
reject; preview links retain this content workspace on the owning server.
`evaluateDependencies`
reads canonical provider status, then rechecks the captured ledger/item revisions
and current artifact bytes under the native writer mutex. It persists a diagnostic
snapshot with ledger/item/source/evidence revisions, conjunctive blockers and links,
never authority or dispatch state.
Callers re-evaluate before using readiness; stale external-I/O snapshots conflict.

### Sentinel prompt-job store

`sentinel-refrains/refrain-store.ts` owns `sentinel_scheduled_jobs` and
`sentinel_scheduled_job_runs` in the shared native database, keyed by workspace,
parent Sentinel and job. These definitions are distinct from the ledger's
item-linked `sentinel_todo_jobs`. Transactions enforce the ten-job limit,
expected revisions and a single active run per job. The public history contains
the last 20 runs; active records remain protected from pruning.
Run records retain queue/turn identities; startup recovery clears handback fields
left by older servers. Gate runtime state stays in the
job's JSON record; `updateGate` applies it without a revision bump only while the
evaluated `gateScript` is unchanged. Definitions and snapshot files
are machine-local, excluded from snapshot export/import and cleared by ledger wipe.

### Sentinel dependency operations

`sentinel-dependency-store.ts` owns machine-local `sentinel_dependency_wakes`,
`sentinel_dependency_polls`, `sentinel_dependency_admissions` and
`sentinel_dependency_ralph_starts`. Ledger wipe clears them transactionally;
snapshot import/export excludes them. Startup migration retains admitted job
identities and evidence while removing approval settings. Pending wake guidance
uses ordinary Sentinel conversation authorization.

`SentinelDependencyActions` commits ready evidence and one wake per graph
generation before `deliverOnce` transports it. Local polling and transport
recovery share the trigger scheduler; matching owner/item/PR merge rules can own
transport. Readiness wakes the owning Sentinel for a decision and never launches
work automatically. Manual items remain tracking-only.

Normally user-authorized dispatch evaluates all prerequisites under the shared
writer before reserving a durable launch receipt. Owner and concrete local target
routing remain distinct. Preparation and SDK handoff recheck evidence; handoff
persists the start. Admission identities and Ralph step-start keys block duplicate
execution across restart. Queue errors and uncertain acceptance never re-arm work;
recovery retries transport only. Normal task permissions and Ralph Start approval
remain enforced by their existing paths.

Graph replacements record exact generations, including identical selectors and
empty edge sets. Source/upstream item revisions and known ancestor evidence
invalidate pending wakes and admissions atomically. Started admissions expose
`dependencyReadiness.requiresReview` and errors without cancellation or changes
to fulfillment/user verdicts. Started whole-session Ralph continuations retain
their native session and step identities through later graph edits. Removing
edges cannot erase existing duplicate guards. Prerequisite-free tracked launches
reserve no admission or step keys; their iterations and final checks continue only
while the item has no admission rows or prerequisites and its linked local Ralph job
matches the session, workspace and parent owner.

### Chat binding stores

`commit_chat_bindings`, `pull_request_chat_bindings`, `work_item_chat_bindings` and
`note_chat_bindings` all have the shape `workspace_id, <key>, task_id, created_at` with
`PRIMARY KEY (workspace_id, <key>)`, so their stores extend `ChatBindingStore`
(`server/shared/chat-binding-store.ts`), which prepares the statements from a
`(table, keyColumn)` pair — compile-time literals only, never runtime strings — and owns
`list`/`get`/`bind`/`unbind` plus `migrateLegacyScopes`. `list` aliases the key column to
`key` in SQL so row typing stays static. Subclasses keep only their domain methods:
`rebind` (commit), `load`/`listByTaskId` (PR), the note path/prefix rename and delete
sweeps (note). The PR and Work Item stores are the only migrate-on-access users — every
public method takes a trailing `legacyScopeIds` and migrates before querying; commit and
note stores never call it. All four export their `XxxChatBinding`/`XxxChatBindings` types
as aliases of the shared `ChatBinding`/`ChatBindings`.

### Commit chat bindings

`commit_chat_bindings` is the routing source of truth; each commit chat also carries a
denormalized `metadata.commitChat = { commitHash, commitMessage? }` on its process row, written
from the validated `ChatPayload.context.commitChat` at creation. It survives HEAD moves,
restarts, forks, and archived bindings, and feeds the conversation metadata popover. A rebind
after amend/rebase updates `metadata.commitChat.commitHash`, keeps any saved message, and rolls
the binding back if that update fails, so routing and the displayed commit cannot disagree.

### PR chat metadata

PR chats denormalize `metadata.pullRequestChat = { prId, repoId?, prNumber?, prTitle?, originId? }`
from the validated `ChatPayload.context.pullRequestChat` at creation, so follow-up turns and
anything reading process metadata can recognise a PR chat without re-reading the queue payload.
Absent for every other chat kind.

The commit, PR, and Work Item fresh-chat routes archive the bound process and clear only that
target's binding — nothing is forked and no turns are copied, so the next lens send creates an
empty chat. See [rest-api.md](rest-api.md).

### External bot control contract

Forge's `GenericProcessMetadata.botControl` stores
`{ state: 'active', source: 'teams' | 'whatsapp', controllerKey, controllerLabel,
externalThreadUrl? }`, independently of provider/turn source. Trusted bridges use
fixed integration identities from `server/messaging/bot-control-metadata.ts`;
validation rejects extra fields and unsafe URLs. Links additionally require
owning-binding authorization. `features.botManagedConversations` is live and
default-off. Forks preserve transcript/provider/source provenance but remove
ownership before persistence and process-added events.

### Trusted admission and release

Initial admissions carry URL-free `QueuedTask.botControl` outside public payloads,
persisted in schema-39 `queue_tasks.bot_control`. Queue restore/requeue preserves
trusted control; lifecycle registration rereads it under process mutation admission
before execution. Native readers accept schemas 38–42. Existing-topic adoption in
`server/messaging/bot-control-admission.ts` verifies workspace/controller, persists
a claim before enqueue, and compensates only that exact new claim on rejection.
Observers are reconciled against exact accepted task/workspace/process/request/prompt
identity before compensation. Follow-ups cannot replace existing ownership.

Teams/WhatsApp binding owners serialize admission with removal. Removing the last
live binding persists a `releasing` intent, clears process/owning-queue control,
then saves a `released` tombstone; remaining live bindings retain control.
`releaseBotControlledConversation` shares admission with registration and validates
canonical initial-task authority. A fork's inherited `queueTaskId` is provenance,
not permission to read or mutate its source queue. Queue changes use failure-atomic
`replaceBotControl` compare-and-set. Failed removal compensates exact control/links;
durable intents reconcile on startup/inbound/reconnect independently of gates.

### Receipt routing authority

Receipts are repo-scoped. Pending targets require matching queued/running origin
tasks, preserving initial provenance across gate changes. Teams relay-off managed
admissions retain `admissionOnly` receipts for routing/deduplication but never
deliver answers or questions, including after relay enablement. Released/releasing
tombstones deduplicate but cannot route quotes, answers or `ask_user` questions.
Question transports recheck authority before posting, and the question hub
rechecks before accepting replies. WhatsApp persists/validates `questionIds`.
Selection, reconnect and receipt compaction do not claim/release ownership.
Malformed receipts fail restoration; typed release failures allow unrelated work.

### Public control projections

`server/processes/bot-control-read-model.ts` strips private control and projects
coc-client's safe top-level `BotControlPresentation` under the owning server's live
gate across process REST, summaries/pinned, queue/history and realtime surfaces.
Summaries extract control without process hydration. Queue follow-ups read current
ownership; only pending initial chats may use trusted queued control. Cancelled
origins/orphaned follow-ups cannot revive it; lookup failures propagate.
Public writes reject claims/releases and preserve ownership/workspace on full
metadata replacement under mutation admission. Explicit workspace reads verify
persisted identity. Malformed control is omitted with content-free diagnostics;
unauthorized links are omitted without discarding valid provenance.

### Key Features

- **Column semantics** — `pinned_at TEXT` / `archived INTEGER` back pin and archive (per
  process and per turn); `seen_at TEXT` backs read/unread; `lastEventAt` is set on `addProcess`
  (= `startTime`) and updated on `appendConversationTurn`.
- **Seen-state reads** — `getSeenMap` and `getUnseenCount` run synchronously on the shared
  handle, so they must stay index-only: `idx_processes_ws_seen`
  `(workspace_id, status, end_time, seen_at, id)` covers both. Large `result` values sit in
  overflow pages ahead of `seen_at`/`end_time`, so any table lookup walks every row's chain
  and blocks the event loop. Additive indexes like this one are created idempotently without
  a schema version bump, preserving the Rust reader's version contract. Callers read a
  workspace's seen map once per request, never per row.
- **Context window tracking** — `tokenLimit`, `currentTokens`, and optional `systemTokens` /
  `toolDefinitionsTokens` / `conversationTokens` persist on the process record for snapshot
  replay.
- **Per-turn provider attribution** — `ConversationTurn.provider` and `ConversationTurn.segmentId`
  record the concrete AI provider that ran the turn and the provider segment it ran in, written
  when the turn is recorded from the provider the request was accepted for. Neither is
  re-derived from `metadata.provider` or the current binding, so turns keep their original
  attribution after a conversation switches providers and a segment boundary stays provable.
  NULL on turns predating the fields; those fall back to the process provider for display only.
  `segmentId` is also absent while the segment is unknown — a cross-provider user turn is
  recorded before the target provider reports a session. Executors supply both (the follow-up
  executor directly; `ChatBaseExecutor` hands them back on `ChatModeExecutionResult` for the
  lifecycle runner to write). Carried through fork copies and the shared
  `serializeProcess`/`deserializeProcess` path; build the fields with
  `turnProviderAttribution()` in `packages/coc/src/server/processes/active-provider-session.ts`.
- **Teams reply correlation** — optional `ConversationTurn.relayRequestId` (`relay_request_id`
  in SQLite) binds a Teams-origin user turn to its workspace-scoped outbound receipt.
  The queued chat payload carries the same opaque ID through execution; a deferred
  `PendingMessage` carries it into the drained user turn. It contains no sender or
  message content and survives SQLite, file-backed serialization, and fork copies.
- **Relay projections** — optional `getProcessOwnerProjection`, `hasRelayRequestAdmission`,
  `hasRelayReceiptTurn` and `getRelayRequestProjection` answer request-correlated relay
  questions without hydrating a process. `projectRelayRequest` (forge
  `relay-request-projection.ts`) is the reference semantics; SQLite answers with bounded
  reads on `idx_turns_relay_request` and `idx_turns_process_role` in one read transaction,
  selecting only the settled answer text and failure evidence between a request's user
  turn and the next user turn. The Rust process reader accepts schema versions 38–42.
- **Automation attribution** — `ConversationTurn.turnSource` is JSON in `turn_source`.
  Cron, wakeup and trigger identifiers survive SQLite, JSON serialization and fork
  copies. Sentinel wakes carry their fixed `deliveryId` on queue/pending context,
  turn source and `relayRequestId`, allowing shared message admission to reconcile
  accepted receipts even after queue history is cleared.
- **Active provider/session binding** — `AIProcess.activeProviderSession` (`active_provider_session`,
  JSON) holds `{ provider, sessionId?, segmentId, firstTurnIndex }` as one value, so the provider
  that owns the conversation and the native session id that continues it can only ever be written
  together. `metadata.provider` and `sdkSessionId` remain compatibility projections: never combine
  a provider read from one with a session id read from the other — resolve both through
  `readActiveProviderSession()` in `packages/coc/src/server/processes/active-provider-session.ts`,
  which projects pre-binding processes from the legacy fields. An `updateProcess` that writes only
  `sdkSessionId` moves the binding's session id in the same UPDATE so it cannot go stale. NULL on
  processes predating the column. Forks copy the canonical transcript and provider attribution
  but start with neither an SDK session id nor an active binding, so their first follow-up
  reconstructs a fresh session. `forkProcess` options can place the copy in another workspace
  and working directory and keep the source title; `POST /api/processes/:id/move` uses this. During a cross-provider turn the binding still names the
  outgoing provider until the target reports a session id, so stop/cancel resolves the running
  provider from the bridge's `inFlightTurns` registry first and skips the persisted session id
  when it belongs to the other provider.
- **Pending messages** — `pendingMessages` in process metadata; append atomically with
  `appendPendingMessage(processId, message)` and remove with `removePendingMessage(processId, messageId)`
  under the store's atomic write boundary. Deferred queue tasks retain stable message IDs and
  append their user turns only at execution. Never read-modify-write the array through
  `updateProcess` — concurrent follow-ups lose updates.
- **Prompt autocomplete** — `getBestPromptCompletion` and `getPromptAutocompleteContext` supply
  ghost text.
- **Workspace ID re-keying** — `renameWorkspaceId(oldId, newId)` atomically rewrites physical
  workspace IDs across workspace records, process rows and metadata, seen-state-bearing history,
  workspace-scoped bindings, task groups, loop/container routing references, and
  queued/scheduled repo IDs. Origin-scoped IDs stay keyed by their origin values unless a row
  still uses the physical workspace ID directly.
- **Conversation cost read model** — process detail derives `conversationCostEstimate` from
  turn-level token usage without persisting it. Pricing model resolution starts at
  `metadata.model`, falls back to `config.model`, and is overridable by a later user turn with a
  `model` field. Forge prices known models, including GPT-6 Astra, Luna, and Sol, at the
  published Copilot default-tier token rates; unknown models remain unpriced. `token-usage`
  events may carry live `cumulativeTokenUsage` plus a derived estimate for running-chat UI;
  final process reads are authoritative.
- **Dream internals** — analyzer and critic steps persist as read-only internal process records
  (`dream-analyzer` / `dream-critic`) whose `metadata.dreamStep` carries workspace ID, Dream run
  ID, purpose, read-only/no-tools policy, parent Dream process ID, and analyzer-to-critic
  linkage. Completed outer `dream-run` metadata stores both IDs under `metadata.dream`, so queue
  history and task-detail fallbacks link them without loading full results. An outer run
  aborting mid-step finalizes the internal process `cancelled`.

### Convenience Methods

`pinProcess`/`unpinProcess`, `archiveProcess`/`unarchiveProcess`,
`archiveProcesses`/`unarchiveProcesses`, `getPinnedProcesses`. `setPinOrder(workspaceId,
entries)` rewrites `pinned_at` in one transaction for rows that are already pinned in that
workspace (never pins, never crosses workspaces) and returns the ids it updated — `pinned_at`
is the Pinned section's sort key. Individual and batch archive publish synchronous
`process-updated` events with owner-qualified archived process snapshots, allowing
server runtime owners to revoke work before archive returns. Batch events deduplicate
IDs and skip missing rows.

`softDeleteTurn` / `restoreTurn` / `hardDeleteTurn` and the `deleted_at` column exist on
`SqliteProcessStore`. Full and paged process reads retain `deleted_at` rows; pinned
turn queries exclude them. Seen-state, pin, and archive HTTP surfaces are catalogued in
[rest-api.md](rest-api.md).

### Task Group Registry

`SqliteTaskGroupStore` (forge) owns `task_groups`/`task_group_members` over the shared database
handle; `TaskGroupService` (`packages/coc/src/server/task-groups/`) wraps it. Feature change
hooks — `onRunChanged` on the Dream store, a dataDir-keyed module listener
on `RalphSessionStore` — project run/session records into the registry via `feature-sync.ts`.

Group statuses normalize to `draft | running | completed | failed | cancelled`; feature states
like `reducing`, `approved`, or `grilling` ride in `extra.detailStatus`. Child tasks carry
`payload.context.taskGroup = { groupId, groupType, role, itemKey?, workspaceId }`, mirrored into
`AIProcess.metadata.taskGroup` and forwarded on history items. Dream groups are `hidden`
(linkage-only).
Registry writes are best-effort: failures log and never break orchestration.
Tests injecting a file store get an in-memory registry.

`parent_group_id` (schema v29) lets a group name a containing group; it is `NULL` for every
run-style group and for flat chat folders. Membership helpers: `unlinkChild(workspaceId,
groupId, processId)` drops one process's links in a group, `findMembership(workspaceId,
processId, { type })` resolves a process to its group, and `listMembershipsByProcess(
workspaceId, { type })` returns a `processId -> groupId` map in one query. Both lookups join
`task_groups`, so a member row whose group is gone resolves to nothing. `removeGroup` deletes
the group and its member rows in one transaction. `findGroupAnywhere(groupId, { type })`
locates a group without knowing its workspace, so a caller can tell "no such group" apart from
"that group lives in another workspace".

### Chat Folders

User-created chat folders reuse the registry as `task_groups` rows of type `chat-folder`
(`CHAT_FOLDER_GROUP_TYPE`), one `task_group_members` row per filed process, with `color` and
`sortIndex` in the `extra` blob. They deliberately register no client task-group descriptor —
a folder has no run lifecycle and must never render as a run header. The native
`getProcessSummaries` page resolves each folder within its read snapshot, using the
latest valid membership by `linked_at` and row ID; Forge maps it to `folderId`.
List views do not query folder membership. REST lives in `packages/coc/src/server/processes/chat-folder-handler.ts`
under a dedicated `/chat-folders` namespace — generic task-group mutation is never exposed over
HTTP, so a client cannot touch a live Ralph session's group record. UI is gated by the
`features.chatFolders` flag; the routes and schema are not.

## Supported upgrade floor

CoC upgrades data written by releases from 1 October 2026 (SQLite schema v39)
onward. Older upgrade paths are deleted: pre-SQLite JSON process history
(`~/.coc/repos/<id>/processes/`), `workspaces.json`, path-only `ws-*` workspace
IDs, `.vscode/tasks/`, the task-group and commit-chat backfills, and SQLite
schema steps below v39. Older data must first be opened once with v3.5.59. A configured `store.backend: file` value
warns at store creation and uses SQLite. New startup migrations state when they
can be removed, and the floor moves forward about once a quarter.

## Queue Persistence

`server/queue/sqlite-queue-persistence.ts` persists each synchronous queue-change
event in one native SQLite transaction, including the repo-path mapping and all
affected task/order rows. The repo-path cache advances only after commit. Forge's
`TaskQueueManager.enqueue` removes a rejected pre-execution admission and any
newly activated repo gate, emitting compensating removal/gate events before
`taskAdded`. Existing gates and unrelated tasks remain intact; admission and
compensation errors propagate together. Trusted bot adoption can then roll back
its new process claim without leaving executable rejected work in the queue.

Conversation tasks persist `config.processPredecessorId` to retain admission order across
priority changes, reordering and restore. Queued cancellation rewires successors to the
cancelled task's predecessor. Execution reservations retain conversation ownership until
provider cleanup settles, including cancellation and timeout. Store-owned
`conversationExecutionAdmission` reuses `ProcessOperationAdmission` to serialize queued
turn execution and inline/manual compaction through provider settlement, independently
of short mutation admission. Queued compactions use non-retrying tasks with provider-owned
timeout and queued-only cancellation. They recover on restart; interrupted running
compactions settle as failed without replay.

### Sentinel additional instructions

`processes/sentinel-additional-instructions.ts` owns `metadata.additionalInstructions`
(`{ text, updatedAt }`, missing = empty) for every Sentinel chat.
Only its REST route writes it; forks drop it, and it never propagates to delegated or child chats.
The saved text rides the outgoing user turn as one `<coc-sentinel-additional-instructions>`
block after the Sentinel mode directive, only on turns that carry that directive (first turn,
history rebuild without a resumable session or provider switch, first turn after a completed
compaction, directive drift). Executors read the value fresh at that boundary; edits stay pending
on ordinary turns, and failed/cancelled/queued compactions do not activate them. The block stays
out of the system message and the `chatModeContext` marker, is not disclosed in the stored turn,
and grants no permissions. A provider's own automatic compaction (a completed 'compaction'
timeline item, see below) counts as a completed compaction for re-injection.

### Provider-run compaction

Providers that compact on their own during a turn report it through
`SendMessageOptions.onCompaction` (`ProviderCompactionEvent`: `id`, `phase`
started/completed/failed, `trigger`, `execution` background/blocking, tokens before/after):
Copilot `session.compaction_start`/`_complete` (infinite sessions, background from 80%,
blocking at 95%; manual and sub-agent ones ignored), Claude `status: compacting` +
`compact_boundary` (auto), Codex `compacted` rollout records found on the usage poll and at
turn end, Freehand journal `compaction`/`compaction_failed` records via
`AcpUsageReader.compactions`. `BaseExecutor.buildCompactionHandler` keeps one
`type: 'compaction'` timeline item per id on the streaming assistant turn (updated in place,
persisted with the timeline) and relays a `compaction` SSE event; the SPA shows
`ProviderCompactionNotices` under the reply. `hasProviderCompaction` makes the repo-group,
chat-mode and chat-style blocks re-inject on the next turn.

### Chat auto-compact

`processes/compact-process.ts` resolves `SENTINEL_COMPACTION_INSTRUCTIONS` from
authoritative `metadata.mode` for automatic and unfocused manual compaction. Nonblank
manual instructions override it verbatim; ordinary chats retain provider defaults.
Queued payloads and compaction metadata persist the resolved instruction. Copilot
forwards it to the history RPC; Claude uses the native `/compact` argument; Codex
ignores custom instructions and warns.

`processes/auto-compact.ts` owns `metadata.autoCompact`, default off per conversation in
every chat mode (Ask, Autopilot, Ralph, Sentinel). The default `thresholdTokens` is 700000,
a finite positive safe integer. The lifecycle runner's `onResponseCompleted` hook checks
after a completed, persisted first or follow-up response, before pending-message drain. One mutation admission claims the latest non-display-only
assistant turn and admits its task (`lastEvaluatedTurnIndex`, one attempt per response) only when
`currentTokens > thresholdTokens`, independently of `tokenLimit`. Unknown usage, pauses
and pending manual or automatic compactions skip; settings saves and resume never trigger.

Ordinary Ask/Autopilot chats with owner-matching scheduled-job metadata use the same
admission and failure rules. Jobs enable compaction at their configured absolute
threshold (default 100000), with `REFRAIN_COMPACTION_INSTRUCTIONS` retaining job context
without granting Sentinel identity or ledger-writing authority. The job owns that setting
(`autoCompactSettingsLockedReason`): the settings PUT rejects, resume stays allowed. Other
chats compact with provider-default instructions.

Automatic attempts admit ordinary durable compaction tasks with `payload.trigger: 'auto'`,
always queued. The owning queue's `enqueue(..., { beforeQueuedProcessTasks: true })`
inserts the boundary and rewires queued successor dependencies before publishing one
persisted change; rejected admission restores those edges before compensation.
Buffered messages/reviews retain stable receipts and order behind the boundary,
ahead of later arrivals. Manual compaction follows existing admitted/buffered work.
Restart recovery and queued-only cancellation share `/compact` behavior;
running compactions keep provider-owned lifecycle without a CoC wall-clock deadline
for Copilot, Claude or Codex (see `sdk-wrapper.md` for Codex cancellation limits).
Usage still above the absolute threshold settles as `insufficient`;
failed/insufficient attempts pause after two consecutively, unsupported providers pause
immediately, cancellation does not count. Stale tasks reconcile from their compaction
records on the next check.

Unsupported persisted settings, including `thresholdPercent`, fail closed without
migration, enabling or mutation. Checks return explicit failure diagnostics and log
warnings; resume returns `409 AUTO_COMPACT_UNSUPPORTED_STATE`. An explicit valid PUT
replaces unsupported state, including an OFF configuration. Admission errors retain
their original compaction error; settlement persistence failures also return
`settlementError` and log both errors.

## Process Lifecycle

States: `queued → running → completed | failed | cancelled`.

**Restart recovery:** queue persistence restores tasks into stopped per-repo executors. The
composition root activates queue processing only after routes, late-bound executor capabilities,
WebSocket infrastructure, and the listening HTTP server are ready. `restartPickupDelayMs` then
applies to those startup executors; repo executors created after activation start immediately.

Chat requeue retains the task ID, process ID, request correlation and trusted control,
keeping Teams/WhatsApp receipts authoritative. Registered origins require exact persisted
workspace/admission identity and resume through the follow-up path at their first user turn,
preserving transcript/provider/control. Cancellation is honored. Recovery admission is
transactional: rejected persistence retains the running row for retry; exact accepted
observer failures retain queued admission. Other task kinds receive replacement IDs.

`sweepOrphanedRunningProcesses` runs after `restore()`, finalizing processes left by an
unclean shutdown (`running → failed`, `cancelling → cancelled`). Exception: a `running` process whose ID a
re-enqueued chat follow-up points back at via `payload.processId` is revived to `queued` to
match the task still in the queue. `cancelling` processes are never revived. Dangling streaming
assistant turns are finalized `interrupted` either way.

Key persisted metadata:
- `type` — task type (chat, workflow, script, …)
- `config` — model, mode, workspace, tools
- `pendingMessages` — buffered follow-ups
- `pendingAskUser` — pending interactive question
- `browserMode` — sticky prompt-only browser activation. Enabled `/browser`
  submissions carry initial state through queue context into process metadata;
  follow-up admission persists activation, and owner-scoped metadata patches
  clear it. Turn context reads current durable state under process admission.
  Cold resume copies the saved value rather than parsing historical commands.
  Tool registration and guidance also require the live feature and repo gates.
- `stoppedChatResume` — stopped-chat resume state; `{ resumable: false, reason:
  'strict-resume-failed' }` marks a conversation that cannot continue after provider
  strict-resume failure

## Conversation Turns

Each turn carries `role` (user/assistant/system), `content`, `toolCalls`, and `metadata` (model,
token usage, timing). `interrupted` / `interruptionReason` mark assistant turns kept after a
mid-stream failure or timeout for display and audit only — prompt-history builders skip them, so
partial output is never replayed.
