# Server Architecture

CoC (`packages/coc/`) is a Node.js CLI and HTTP server for AI chats and queued
work. The server serves the dashboard and owns runtime orchestration.
`forge` supplies shared
process and queue utilities, the skill resolver and the template engine; coc's `src/agents` owns provider sessions; `coc-native`
supplies native SQLite and indexes. See [monorepo.md](monorepo.md) for package boundaries.

## CLI and Source Layout

### Entry points

`packages/coc/src/index.ts` enters Commander in `src/cli.ts`; `src/commands/` implements
dashboard serving, queues, skills, plugins and data management.
Use `coc --help` and `coc <command> --help` for command and option contracts.

`src/config.ts` resolves configuration; `src/config/schema.ts` validates it.
`src/ai-invoker.ts` builds the CLI's provider-backed AI invoker.
`src/server/index.ts` contains `createExecutionServer`, the composition root.
`src/` paths are CoC-package-relative; other module paths are server-relative;
bare executor filenames below resolve under `packages/coc/src/server/executors/`.

## Server Module Layout

### Navigation

Feature directories own domain behavior; infrastructure composes them and routes expose them.
This table locates boundaries, not individual implementation classes.

| Module | Responsibility / detailed reference |
|--------|-------------------------------------|
| `core/`, `shared/` | HTTP helpers and shared server contracts |
| `infrastructure/`, `routes/` | Bootstrap wiring and route registration |
| `admin/`, `config/`, `preferences/` | Runtime settings and scoped preferences; [admin config](admin-config.md) |
| `logging/`, `dashboard/` | Diagnostics and active-workspace state |
| `workspaces/`, `repos/` | Workspace registry, groups, repository access and per-workspace Rust `RepoFiles` handles (listings, blobs, replace, guarded deletion, file indexes, fresh content search); a handle is reused only for the live root; metadata Git reads use forge’s host/WSL adapter. Deletion requires a physical workspace and live default-on `features.explorerDelete`; [native contract](../../../../packages/coc-native/AGENTS.md) covers guards, index refresh after partial failure and best-effort race revalidation |
| `processes/`, `task-groups/` | Conversation lifecycle and grouping; [process store](process-store.md) |
| `queue/`, `executors/` | Multi-repo scheduling, dispatch and turn execution |
| `schedule/`, `cron/`, `triggers/` | Scheduled work and event-driven execution; [cron](cron.md) |
| `tasks/`, `templates/` | Task/plan files, comments and reusable templates; [task comments](task-comments.md) |
| `notes/`, `sync/` | Scoped notes and synchronization; [notes](spa/notes.md), [sync](sync.md) |
| `skills/`, `prompts/`, `llm-tools/` | Instructions, prompt resources and tools; [LLM tools](llm-tools.md) |
| `providers/`, `agent-providers/` | Provider selection, quota/status and model catalogs; [SDK](sdk-wrapper.md) |
| `mcp-oauth/` | Interactive MCP authorization; [MCP settings](mcp-settings.md) |
| `front.ts` | Running behind `coc-server`, the Rust front: `clientAddress(req)` (the only source of a client's address for locality checks) and the front's public address; [Rust front](../../../../packages/coc-native/AGENTS.md#rust-front) |
| `mcp/` | CoC's own loopback MCP endpoint at `/mcp` (chat tools); [MCP settings](mcp-settings.md#coc-as-an-mcp-server) |
| `git/`, `worktree/`, `work-items/` | Git operations and origin-scoped work; [Git/PRs](spa/git-and-prs.md), [work items](spa/work-items.md) |
| `memory/` | Memory integration; [memory system](memory-system.md) |
| `ralph/`, `dreams/` | Iterative and background orchestration; [Ralph](ralph.md), [admin gates](admin-config.md) |
| `decisions/` | Shared structured-decision service for routes and tools |
| `canvas/`, `kusto/` | Canvas persistence and query execution; [canvas](spa/canvas.md) |
| `streaming/` | Process SSE and dashboard WebSockets; [streaming](streaming-architecture.md) |
| `terminal/`, `language-servers/` | PTY and language-server lifecycles; [language servers](language-servers.md) |
| `servers/` | Remote server connections; [remote servers](remote-servers.md) |
| `messaging/` | Teams/WhatsApp routing and durable answer relays |
| `storage/` | Startup migrations, snapshots, import/export and wipe |
| `spa/` | Bundled React dashboard; [SPA shell](spa/shell.md), [clone routing](spa/clone-routing.md) |

Endpoint shapes belong in [rest-api.md](rest-api.md);
transport contracts belong in [streaming-architecture.md](streaming-architecture.md).

## Server Startup

### Composition and readiness

`createExecutionServer` wires stores, runtime configuration, queues, services, routes and transports.
Filesystem consumers share `shared/native-watch-service.ts`; watcher infrastructure
binds workspace subscriptions and removes them together. Server scopes isolate
equal workspace IDs and shutdown while sharing one process-wide native owner.
Rust shares canonical-root watches, debounces paths and signals full rescans.
The template watcher uses a recursive `.vscode` subscription and filters
its relative paths; missing/replaced configuration roots recover through native
health checks. Repository-wide recursive subscriptions would force Windows UNC
polling to scan unrelated source/build trees before startup can complete.

Server background timers share one `BackgroundScheduler`
(`schedule/background-scheduler.ts`) created in `createExecutionServer` and shut down
once on close (it aborts and awaits in-flight runs). Jobs are namespaced
`<family>:<id>`: `cron:`, `wakeup:`, `trigger:`, `schedule:`, plus the singleton
`dreams:idle`, `heap-monitor` and `stale-tasks` loops. Recurring jobs re-arm after a run
settles, skip overlapping firings unless they opt in, and back off on failure when asked.
Connection-scoped timers (WebSocket/SSE heartbeats, terminals) stay local.
Consumer tests inject batches.
See the [native watch contract](../../../../packages/coc-native/AGENTS.md#filesystem-watch-batching).
Startup migrations reconcile workspace registration,
process history and workspace IDs. Orphan recovery lists running/cancelling headers
without conversations and rechecks metadata through `getProcessInfo`; only finalization
reads the affected transcript. `node packages/coc/scripts/bench-startup-recovery.mjs`
measures this path against disposable multi-workspace chats after a CoC build.
Model metadata warm-up runs before listening;
a failed catalog warm-up is logged without blocking the listener.
Startup installs configured `skills.defaultSkills` into the global skills directory;
`DEFAULT_BUNDLED_SKILLS` in `src/config.ts` includes `propose-diff` for read-only
patch proposals that require explicit user approval before application. Bundled
payloads and their registry live in `packages/forge/resources/bundled-skills/`
and `BUNDLED_SKILLS_REGISTRY` in `packages/coc-native/rust/core/src/forge_skills/bundled.rs`.

`infrastructure/queue-infrastructure.ts` restores SQLite queue state with execution
stopped. Restoring a repo can create its executor before late-bound services exist.
After wiring completes and HTTP is listening, `activateQueueProcessing()` starts existing
executors and enables auto-start for later lazy repo executors, subject to auto-start policy.
A timing delay is not a readiness boundary.

### Multi-repo execution

`MultiRepoQueueRouter` routes work to per-repo queues and exposes an aggregate
dashboard view. Pauses, task delays and implement-plan chain gates remain repo-scoped;
one repo's gate does not block another repo. Gate and queue-control changes persist
through queue events. `queue/queue-executor-bridge.ts` wires references before starting its executor.
Forge's queue executor clears task and drain deadlines when the corresponding operation settles,
so completed work does not retain referenced timeout handles.
`skill-config-resolver.ts` supplies host-filesystem skill directories to the native
provider runtime and selected-skill file references. WSL repository roots use
host-readable UNC paths on Windows; global/configured skill paths retain their
host namespace, independently of the repository's execution context.

## Executors

### Dispatch and shared turn flow

`executors/executor-registry.ts` dispatches task types to chat, shell and
specialized executors. `process-lifecycle-runner.ts` owns lifecycle and pending-message draining.
Sandbox admission and each queued dispatch await the late-bound `prepareChatWorkspace`.
The bridge passes the prepared sandbox through internal executor arguments for that
dispatch only; it is never stored in task payloads or reused by later turns.
Direct executor entries prepare themselves. Leaf executors still validate path
containment before tools or SDK creation. `SandboxService` restores the owned checkout,
validates all candidate process paths before publishing rebinding, and updates saved
directories.

The router moves the existing queue, executor and persisted root together, retaining pending work and
pause state. Sandbox paths must resolve inside that checkout; missing records,
repositories or retained branches block SDK dispatch. Copilot receives the resolved
directory explicitly on create and resume.

Delegated review admission also invokes `MultiRepoQueueRouter.recoverPendingMessages` on the
recorded parent workspace. The owning bridge serializes recovery with follow-up admission,
reconciles terminal head receipts and admits one live head task. Completed/failed parents can
recover; active tasks, stopped parents and pending questions/answers keep buffers untouched.
Later messages drain through the normal lifecycle, preserving user-before-review ordering.
Chat modes are Ask, Autopilot and Ralph; incoming `mode: 'plan'` normalizes to Ask.

First turns (`ChatBaseExecutor.execute`) and follow-ups (`FollowUpExecutor.executeFollowUp`) share:

1. `chat-turn-context-builder.ts`: per-turn tools and interactive handles.
2. `chat-turn-system-message.ts`: canonical system-message assembly. The shared
   `system-message-builder.ts` prepends default autonomy instructions for every provider
   and user-facing executor; chat modes and follow-ups share the same text. Sentinel
   job-review rules come from coc-client `sentinel-job-review-instructions.ts`.
3. `chat-turn-policy-resolver.ts`: provider-aware model, effort and context policy.
4. `chat-turn-runner.ts`: common `sendMessage` options and callbacks.
5. `chat-turn-settlement.ts`: token roll-up and turn-end side effects.

`ChatBaseExecutor` supplies prompt decoration and begin/finalize scaffolding to both
paths. First turns add attachments; follow-ups add continuation/session policy.
`BaseExecutor` and `ProcessSessionRegistry` own live streaming, serialized turn writes,
partial-turn capture and cleanup. Durable conversation state belongs to the process
store, not this execution registry.

Sentinel result envelopes contain a short untrusted-JSON prefix and unchanged result data.
The central review contract is appended after configurable admin/repo prompts on every
Sentinel request, including existing/native-resumed, provider-switched and post-compaction
turns; it never depends on stored initial prompts, summaries or child output. Non-Sentinel
review recipients receive the same contract inline. Cancellation remains display-only.

`delegation/delegated-job-store.ts` owns the parent workspace's delegated-job ledger (one
`delegated-jobs` record in the `documents` table).
Optional `remote` registration metadata binds originating/destination server identities,
request ID and launch/follow-up/Ralph kind. Follow-ups require the matching child request;
Ralph requires a whole-session child. Reads and registration reject foreign origins and
duplicate remote workspace/request or session identities independently of connection aliases.
Historical rows retain their existing tracking semantics; transport admission owns proof
of remote identity.

### Remote delegation admission

`delegation/remote-delegation-request-store.ts` provides origin-side admission
reservations in `repos/<parentWorkspaceId>/remote-delegation-requests.json`.
It captures the parent, destination identity and connection hint, request kind,
exact follow-up target, request digest, connector origin and private random receipt
secret (`proofToken`) before a child exists. The origin exposes no endpoint for it.
Atomic publication requests file mode `0600`.
A durable dispatch claim permits one execution attempt; claimed or uncertain requests
require receipt reconciliation. Verified acceptance persists before idempotent
delegated-job registration. Machine-local receipts are excluded from snapshots and
cleared with delegated jobs.

Remote result-origin IDs hash the canonical JSON tuple of parent process, parent
workspace and provider tool-call ID. Strictly valid UUID candidates retain their
exact bytes for replay safety; other candidates set UUIDv8 and RFC variant bits
in the same hash bytes. Local grilling admission keys remain independent.
Reservation validation reads the owner-checked journal first. Invalid new input
raises `RemoteDelegationNotStartedError`; existing claims and journal integrity
errors remain authoritative.

`delegation/remote-delegation-auth.ts` defines the sender-only trust model. Only the
origin makes network requests; the destination never registers, connects to or calls it,
so it works with zero destination remotes and an unreachable origin. Three concerns stay
separate. Transport authorization is reaching the destination API (loopback, SSH or
DevTunnel account access), the same boundary as ordinary remote `POST /api/queue`.
Origin attribution: `originServerIdentity` is a caller-claimed label that scopes receipt
keys and terminal event IDs, never authority. Receipt ownership: the first durable
destination claim binds a SHA-256 digest of the origin's per-request secret; replays and
receipt reads must present it (constant-time compare). The secret travels only in POST
bodies; receipts omit it. Claims must name this destination and a different origin.
The origin authenticates the destination through its registered connection, health
identity brackets and the `senderPolling` capability.

`delegation/remote-delegation-routes.ts` composes destination admission. Destination
follow-up admission accepts a strict scalar message body through the gateway.
`ProcessMessageDeliveryService.deliverRemoteFollowUpOnce` queues with the destination
execution ID, preserves active provider/strict session resumption, and rechecks exact
owner/visibility during queue routing. Sentinel/Ralph targets are excluded. No desktop
mirror or caller-selected connector/correlation fields enter this path.

`delegation/remote-delegation-launch.ts` admits ordinary Ask/Autopilot chats and native
Ralph interviews/execution through the shared queue preparation and Ralph launch services.
Strict bodies accept content/goal, AI selection and title/priority, excluding caller paths,
parent/connector context and worktrees. Registered destination workspaces supply execution
roots; queue pauses, provider/tier/Auto policy and `ralph.enabled` remain authoritative.
The destination execution ID owns the task and deterministic whole-session Ralph identity.
Workspace roots are rechecked after asynchronous policy resolution before queue admission.

`delegation/remote-delegation-admission.ts` provides the destination gateway.
It captures the exact versioned JSON execution envelope, hashes all keys
canonically and checks kind/workspace/target/digest; mismatches and invalid claims are
refused before any claim (HTTP 400, provably not admitted). A key already bound to another
secret returns 403. The domain adapter receives that captured body and a destination-local
execution ID.
Intent capture caps bytes, depth and node count; domain authorization remains separate.

`delegation/remote-delegation-admission-store.ts` persists destination-owned receipts in
`repos/<destinationWorkspaceId>/remote-delegation-admissions.json` with requested mode
`0600`. Keys qualify origin server, parent workspace and request; destination execution
IDs remain independent of colliding origin IDs. Durable `dispatching` claims admit one
adapter call. Duplicate/uncertain/crash-window claims only reconcile. Rows without a
secret digest are never readable or rebindable; owner reads cannot tell missing, foreign
and digestless rows apart. Immutable accepted children enforce
exact follow-up targets and whole Ralph sessions. Owner receipt reads repair
uncertain/dispatching acceptance from exact queue/process evidence for launches and
queue/pending/user-turn evidence for follow-ups, without enqueueing. Conflicting owners,
task kinds or Ralph sessions fail closed; prepared Ralph journals alone cannot prove admission.
Wire receipts exclude standalone execution bookkeeping and private tokens. Snapshot/wipe
policy matches origin reservations.

`delegation/remote-delegation-results.ts` projects accepted destination claims into
`DelegatedJobResults`, without local jobs or origin reviews. Launch/follow-up relay IDs
identify exact turns; Ralph uses whole-session evidence, not grilling milestones.
First bounded outcomes persist in admissions. Startup captures before queue activation;
SQLite retains needed terminal tasks independently of capped history.

`delegation/remote-delegation-return.ts` admits new Sentinel requests under default-on
`features.sentinelRemoteResults` and a destination advertising `senderPolling: true`; older
callback-verifying destinations report `unsupported` before any reservation. Origin
reservations precede execution. New-input validation failures and failed publication
with a verified absent claim report `not-started`. Unreadable/corrupt journals and
ambiguous publication stay `uncertain`. A 400 reply to the single claimed POST settles
`rejected`; lost/invalid replies and unpersisted acceptance stay uncertain. Known
accepted children retain tracked results when registration fails.

Admission diagnostics contain only category, phase, hashed correlation and allow-listed
validation field paths/codes. Receipt polling persists backoff and verifies both identities,
request digest and bounded owner-qualified links. Recovery ignores the admission flag
and never resends work. Transfer, parent review delivery and To-do assessment stay
independent. Review/connector receipts return assessed replies; missing/archived
owners fail without revival. Trusted review context survives buffering and owner
rechecks at drain/execution. SQLite retains unacknowledged remote review tasks across restart.

### Delegated PR receipts

The ledger retains produced-PR receipts. `recordPullRequest` requires a registered job
and records exact canonical provider/host/repository/number identity with an item ID
and immutable receipt. Repeated submissions reuse that receipt; each distinct PR
remains separate. New submission results are authoritative; prose and historical URLs do
not establish ownership. Ralph submissions resolve the original tracked session
through `ralph/ralph-execution-owner.ts`, including accepted grilling execution
pointers and later iteration/submit processes; a first-task process ID is not
the identity of the entire delegated session.

### Temporary chat image lifetime

Admitted initial and follow-up turns retain image files at their existing managed
per-turn paths on success, error and cancellation, including queued cancellation and
direct follow-up delivery. WSL image-capable providers consume these host files
through the SDK host-path adapter, with workspace distro ownership checks and no
workspace staging copies. `chat-image-policy.ts` preserves images while cleaning
non-image uploads; rejected/unadmitted inputs still use immediate cleanup. There is no
sweeper; OS temp cleanup is environment-dependent.

Delegated threads do not read these paths. Each user image has a durable id,
`img_<10 hex of sha256(dataUrl)>` (`processes/chat-image-ids.ts`), computed from the data
URL the user turn already stores; the turn's prompt lists them in an
`<attached_images ids="…">` line (`decorateChatTurnPrompt`). `send_message`
`attachments: [ids]` resolves them against the invoking chat's user turns only (unknown
id = nothing sent, max 5) into wire attachments (`dataUrl`), which every destination
decodes into its own `coc-attach-*` uploads like a composer upload: local create
(`prepareEnqueueTask` runs `decodeChatPayloadAttachments` for in-process enqueues), local
follow-up (`send-message-capability.ts`), remote create/follow-up (`POST /api/queue` /
`/message` body; a send with images skips tracked remote admission, which carries no
files) and sandbox threads (`imageIds` on `projectThreads.start`, resolved again when
the first message goes out). Remote sandbox threads also still forward the
`<tmpdir>/coc-attach-*/<file>` paths their first message names
(`sandboxes/forward-attachments.ts`).

`prepareFirstMessageAttachments` assembles immediate and delayed sandbox first
messages from authorized optional file paths, resolved chat images and admitted
wire attachments. Required image ids fail before admission and are re-resolved
for delayed sends. Optional files keep best-effort delivery and the ten-file
read cap. Omitted-file counts persist as `attachmentWarning` on the origin's
thread link and appear in start-tool notes and parent run reports, without
filenames, paths or filesystem error text.

### Runtime capability wiring

`executors/executor-runtime-contracts.ts` is the single declaration home for
`ExecutorRuntimeCapabilities` and narrow consumer views (`ChatExecutorRuntime`,
`LifecycleRuntime`, `DreamRuntime`). Late-bound services use getters so executors
observe them after composition. Static configuration stays outside this object.

The composed object reaches `MultiRepoQueueRouter` through `defaultOptions.runtime`.
Each `CLITaskExecutor` bridge extends it once with bridge-owned `inFlightTurns` and
`getDreamRunExecutor`, then forwards that resulting object **by identity** through
`ExecutorRegistryOptions.runtime` and `ChatModeExecutorOptions.runtime`.
Capabilities are not re-declared on layer option types or forwarded field by field.
An `InFlightTurn` records its live `sessionId` from `onSessionCreated`; `steerProcess`
uses it before the persisted binding, so a steer reaches a turn whose session id is not
saved yet, and keeps the compaction guard and same-provider rule.

The contract is checked by `packages/coc/test/server/executors/executor-runtime-wiring.test.ts`.
Live queue settings use the separate typed `QueueRuntimeConfig` port from the
authoritative runtime config service; see [admin-config.md](admin-config.md).

### Provider and session boundary

Provider selection resolves explicit requests or defaults/Auto routing before model/effort policy.
Model precedence is explicit task/turn model, repo mode default, repo general default,
then provider/CLI default.
Follow-ups retain the active provider unless a provider switch is requested.

`continuation-mode.ts` permits native resume only for the same provider's binding.
Cross-provider or unbound continuations create a fresh session using a bounded
handoff from CoC's transcript. A provider's session ID never reaches another provider.
The SDK creates/resumes a fresh session object per turn and never caches session objects
or adds `sendFollowUp`; supported providers may keep only their client process warm.
See [sdk-wrapper.md](sdk-wrapper.md) for provider mechanics.

## Configuration

### Ownership and precedence

Server configuration defaults to `~/.coc/config.yaml`; precedence is CLI > file > defaults.
The Rust shared-helper config registry declares every setting and generates the native/browser `CONFIG_SPEC` trees and types. Rust owns defaults and admin decisions; file validation (`src/config/schema.ts`), structural merge and persistence stay in the server.
`RuntimeConfigService` owns the resolved live server view.
See [admin-config.md](admin-config.md) for runtime semantics and gates; use help for CLI-only options.

## Storage Layout

### Global persistence

The data directory defaults to `~/.coc/`. Native SQLite `processes.db` stores
processes, workspaces, queue and scheduling state.
`createProcessStore()` selects `SqliteProcessStore`; `store.backend: file` warns and is ignored.
File stores are injected test fixtures.
Native-addon failure is a startup failure, not a JavaScript SQLite fallback.

The process schema definitions, migrations and version live in `packages/forge/src/sqlite-schema.ts`.
Tables left by removed Sentinel features (`sentinel_todo_*`, `sentinel_dependency_*`,
`scrubber_*`) stay in existing databases untouched; the `sentinel-todos` snapshot domain
skips them on import/export and clears them on wipe.
Queue tasks, controls and paths live in `queue_tasks`, `queue_repo_state` and `queue_repo_paths`.
`queues.json` is handled by storage snapshot import/export, not live queue persistence.
See [process-store.md](process-store.md) for tables and read/write contracts.

Small per-workspace JSON-record stores keep their records in the generic `documents`
table (`storage/document-collection.ts`: collection, workspace id, id, JSON) instead of
their own JSON files. Group pins (`group-pins`), group folder assignments (`group-folders`)
and the machine-global remote server registry (`remote-servers`) and Teams bridge attempt
history (`teams-attempts`, one record per attempt) use it, with workspace id `''` for global records.
PR review progress (`review-progress`) and recently opened PRs (`recent-opened-prs`, newest 10 per
scope) key records by PR storage id (origin id); PR
route handlers build these stores from the process store's database. The delegated-job ledger
(`delegated-jobs`) keeps each parent workspace's whole ledger in one record so every read
re-validates all rows; its legacy file is imported only when valid, otherwise reads fail closed.
Dream cards and runs (`dreams`) keep each workspace's `cards` and `runs` lists as one record each. Chat pads (`chat-pads`) are one record per workspace and process id. Work item records (`work-items`, keyed by origin scope and item id) and each scope's next work item number (`work-item-counters`) live there too; the listing is derived from the records, and plan versions stay Markdown files under `repos/<originId>/work-items/plans/<id>/`. A scope's legacy JSON, including that of same-origin workspace scopes, is imported on first access. CoC-created Git worktree records (`git-worktrees`) are keyed by workspace and worktree id; the
checkouts themselves stay under `repos/<workspaceId>/git-worktrees/<id>/`.
The remote delegation request and admission journals stay `0o600` JSON files because they hold
proof secrets.
Each store imports its legacy JSON once on first access and deletes it. The
`documents` snapshot domain is machine-local: not exported, cleared by wipe.

Global files include `config.yaml`, `preferences.json`, `skills/`, and bounded system memory.

### Workspace and origin scopes

Per-workspace data lives under `repos/<workspaceId>/`: preferences, tasks/outputs, schedule YAML,
memory, orchestration records, paste context and terminals. Use `getRepoDataPath(dataDir, workspaceId, filename)`
(re-exported by `packages/coc/src/server/paths.ts`) for path construction.
Workspace identity selects the checkout and execution queue.

Shared upstream state is keyed by origin id: work items under `repos/<originId>/`, and PR
review state in SQLite. `repos/origin-scope.ts` resolves canonical
origin identity across same-origin clones. Origin-scoped operations still select a
concrete workspace for filesystem/Git/provider execution; storage identity and
execution identity remain distinct. Repo groups are virtual workspaces whose
registered members supply execution roots and access policy.

Project chat ownership (`workspaces/project-chat-ownership.ts`): a repo that is
a member of exactly one project (repo group without `memberChatsInRepos`) has
its idle chats moved into that project in place (`workspace_id` and
`metadata.workspaceId` change; working directory unchanged; original kept in
`metadata.migratedFromWorkspaceId`), along with wakeups, the Chat Pad, side
notes and artifact/canvas records. Running, queued and bot-controlled chats wait
for the next pass. A chat goes back to its repo when the repo leaves the
project, the project is deleted or sets `memberChatsInRepos`. Passes run at
startup, after project create/update/delete, and every 10 minutes
(`project-chats:reconcile` job).

## Messaging

### Routing and durable delivery

`messaging/` owns independent Teams and WhatsApp managers over `coc-native`.
The shared `WhatsAppBot` uses only native `WhatsAppConnector`; Rust owns
reconnect, quote bodies, programmatic echo suppression and authenticated media.
The bot revokes callbacks/images on stop, serializes native store closure before
restart, and preserves structured delivery/retry failures.
Account/connection settings are server-global; accepted requests and answer receipts
are workspace-scoped. WhatsApp uses explicit repo/topic bindings: account selection
lives at `messaging/whatsapp/native/state.json` and receipts at
`repos/<workspaceId>/whatsapp-native-bindings.json`. Separate native paths keep
Baileys files inactive and preserved, without import or repeated resets. Account
config/auth use `messaging/whatsapp/native/config.json` and
`messaging/whatsapp/native/auth/`. Missing native config defaults off with an unset group;
ordinary restarts preserve native setup, and repair clears only native auth.
Server group creation saves its result only while its connection and selection lifetime
remain current; a superseded success requires selecting the existing group. Creation
failures pass through without automatic replay.
Relays deliver the captured conversation's final answer to its original destination despite selection changes.
Receipts preserve progress; uncertain sends require reconciliation rather than automatic replay.
`teams-channel-binding.ts` persists one
workspace/Sentinel per opaque account/team/channel identity; it validates the workspace,
process owner and Sentinel mode at binding and admission. The owning dashboard or a verified
own-user Teams command configures the binding. Admission serializes with rebinding; receipts
retain their original owner and thread. The fixed grammar rejects Teams repo/topic selection
and explicit chat IDs. Missing bindings never fall back to Global. The separate container
bridge and WhatsApp routing stay independent. Container WhatsApp mappings, global
sessions and push watermarks use `messaging/whatsapp/native/messaging.db` under its
data directory. The original `messaging.db` remains untouched by WhatsApp and serves
Teams; native routing starts empty and persists across restarts. The first verified
native account pins the routing store. Missing identity, storage failures or a different
paired account pause inbound/outbound routing and group creation; the status surface
explains the failure. Repair retains the account pin and uncertain delivery admissions,
so only the original account resumes that store. Container saved
setup lives under `messaging.whatsapp.native` in `config.yaml`; top-level WhatsApp
settings stay inactive. Explicit programmatic overrides can configure fresh setup.
Auth is fixed to `messaging/whatsapp/native/auth` under the resolved data directory;
repair clears that directory and the native group only, rejecting redirected storage.
Config updates preserve archived WhatsApp fields and Teams settings. Container group
creation claims a durable marker before dispatch. Only native retryable failures with
`NotAttempted`/`Rejected` evidence permit replay; provider backoff applies. Uncertain
or interrupted creation survives restart/repair as a group-picker requirement.
Shutdown cancels the request/backoff, and retired callbacks cannot replace setup.
Container outbound watermarks and locks qualify agent, workspace and process IDs.
Each turn retains its destination, and each chunk claims durable admission before
sending; interrupted or unknown sends never replay after restart. Stop/repair
abort inbound/outbound HTTP and sends. Inbound creation captures its store and bot;
late results cannot bind a replacement store. Failed queue responses never become
global sessions. Shutdown retires callbacks synchronously and closes its captured
store even when bot cleanup fails; interrupted startup cannot attach relay listeners.
Replacement startup and repair wait for every prior native shutdown before opening
or removing auth. Failed shutdown blocks reuse of that bridge; overlapping lifecycle
requests admit only the latest replacement and retain one store and relay listener.
Channel bindings are machine-local, excluded from snapshots and cleared by data wipe.
Accepted Teams channel-thread follow-ups acknowledge durable admission directly
without a confirmation post; new chats retain confirmations. Upstream Like admission
and request-correlated final-answer delivery remain independent of acceptance posts.
WhatsApp reserves recognized control-command IDs in its bounded own/known-message
guard before best-effort 👍 acknowledgement and command dispatch. Teams' enabled
channel Likes include commands and skip recorded thread-command IDs. Reaction
failures preserve command handling; acknowledgements use native reactions.
Unhandled WhatsApp inbound failures reply with fixed text and log only the parsed
command type, the failing stage (`command`, `send-reply`, `record-reply`,
`chat-routing`, `chat-admission`, …) and `messaging/safe-error-diagnostics.ts`
fields: class, custom name, symbolic/short numeric code, HTTP-like status and one
`cause` level (`WhatsAppBindingAdmissionError` carries the rejected enqueue as
`cause`). Messages, stacks, chat text, JIDs and paths are never logged.

`messaging/chat-target.ts` shares workspace/topic lookup (`resolveWorkspace`,
bounded `listRecentTopics`, `resolveTopic`) and terminal queue subscriptions
(`onTaskTerminal`) across Teams and WhatsApp. `messaging/relay-answer.ts` locates
each request's user turn by `relayRequestId`, selects the last settled assistant
turn before the next user turn, and formats safe failure notices. Session/usage-limit
errors project only a fixed notice and a recognized UTC/GMT reset time from the last
persisted assistant error; only the latest request can fall back to the failed
process's error. Other failures, cancellations and empty answers use fixed text;
partial output and raw exceptions stay out of relay messages.
Receipt files use `atomicWriteJsonUnique`; transport and delivery formatting
remain connector-specific.

### Removed desktop mirror

The Sentinel desktop-to-phone mirror is deleted. Its `sentinel_mirror_*` tables and
`repos/<workspaceId>/sentinel-mirror-outbox.json` files stay until server data is
wiped (the `sentinel-mirror-outbox` snapshot domain clears them, never exports them).
Stored notice jobs pinned to a desktop origin are suppressed, never sent.

`messaging/incoming-images.ts` prepares admitted images through `core/attachment-utils.ts`:
five images, 10 MB decoded total and 30 seconds per batch. SDK files/history use
`getRepoDataPath(dataDir, workspaceId, 'attachments')/incoming-*`; callers own cleanup
until executor delivery. Download/storage failures reject whole batches and remove partial writes.
`messaging/pending-images.ts` owns connection-scoped captionless descriptor retention:
five per sender/conversation/thread, 256 contexts, 30 minutes from first arrival.
Consumption is once-only and rejects expired or changed workspace/topic bindings.
Explicit selections discard the sender's root batch or every sender in a shared thread.
Controls do not consume; disconnect/restart requires resend. Consumption and failed/expired
instruction IDs are deduplicated; download still applies dispatch-time byte/deadline limits.

Teams/WhatsApp image preparation runs inside durable binding admission after
workspace/topic/mode resolution. Teams uses relay receipts for initial, active and
pending follow-ups; admission-only image receipts remain enabled when answer delivery
and bot control are off. `incomingImageTaskPayload` carries SDK files, image history
and temporary directories through queue payloads. Rejected admission cleans files;
accepted tasks retain ownership through observer failures. The shared lifecycle persists
follow-up image history before execution. Image captions bypass question-answer
consumption and reject control commands. Normal managers enable image reception. Following
instructions consume pending images in the same resolved context, with overflow preserving
the retained batch. WhatsApp forwards a connection signal through route initialization;
Teams pins per-arrival signals through serialized dispatch and receipt callbacks.
Unsupported image transports fail before SDK execution; admitted files follow the
[temporary chat image lifetime](#temporary-chat-image-lifetime) policy.
Captionless Teams roots seed an instruction thread without an AI task, retaining queued
targets and linking grouped roots to the admitted chat. WhatsApp image/prompt references
preserve captured routing and transfer `sourceMessageIds` into durable receipts;
answer-part ordering stays independent.

Teams and WhatsApp parse inbound text with the shared `parseMessagingCommand`
grammar from `coc-native` (slash optional, `help`, `quota`, `git status`,
`compact [instructions]`, `/ask`, `/autopilot`, `/ralph`, `/sentinel`; WhatsApp also supports
`[chatid]`. Unknown `/word` → "Unknown
command" + generated help, never sent to the AI). The CoC routers pass `platform: 'whatsapp'`
or `'teams'`; a spec's `platforms` limits a command to those connectors.
`formatMessagingHelp` derives grouped help from the command/mode specs. Routers
use native WhatsApp bold or Teams Markdown rendered by the manager as safe HTML;
`MESSAGING_HELP_TEXT` is the plain-text fallback. Container Teams keeps its own
command grammar and renders its specs with `formatMessagingHelpCommands` as HTML.
In Teams, `compact` targets the bound chat,
and `/binding show` or `/binding set <workspace-id> <sentinel-id>` manage the channel.
`messaging/messaging-commands.ts` answers repo/topic selection, help, quota (from
`AgentProvidersQuotaCache`), Git status and compact for both routers via a `MessagingSelection`
adapter; routers keep platform state and transport. WhatsApp and Teams channel/thread
quota commands share `formatQuotaReply`: every finite normalized snapshot retains its
remaining percentage and reset date, with `5h`/`7d` labels and Codex limit-id prefixes;
unknown percentages stay unknown. Collection, cache freshness and provider-selection
thresholds belong to the quota cache and provider router. `compact` targets the quoted
WhatsApp answer's chat or selected topic, or the bound Teams Sentinel,
and calls `processes/compact-process.ts` `compactProcess` (shared with
`ChatService.CompactChat`). Busy compaction admits one durable queue operation
through conversation admission, promoting earlier buffered messages first; later arrivals
cannot steer across it. Idle compaction returns the provider result. Queued commands
acknowledge admission and use the per-workspace job-notice ledger for completion,
failure and cancellation at the captured destination; selection stays unchanged. `/ask`, `/autopilot` and `/ralph` parse an explicit mode (a legacy `/sentinel` prefix
normalizes to Ask); plain text has none, so a follow-up keeps the chat's mode and a new
chat starts as read-only Ask. `messaging/messaging-chat-mode.ts` resolves it via
`resolveFollowUpMode` (a still-queued first turn lends its queued mode) at every
Teams/WhatsApp enqueue site. A mode prefix always continues or starts the targeted chat;
there is no separate hand-off job. An empty mode prefix replies "Send a message to start a chat.".
WhatsApp `list remotes` (servers numbered `n`, their repos `n.m`, offline servers bare) and
`list topics <n.m|name@server> [-v]` (10 most recent remote chats, read-only footer) are
answered by `messaging/remote-browse.ts` over the route-layer `WorkspaceDirectory`
(`list()` + `listRemoteChats()` → the remote's `GET /api/processes?workspace=&limit=`).
The `n.m` numbering lives in a per-group in-memory `RemoteRefMemory`; remote repos
never become the selected repo. Local and remote topic lists share `formatTopicList` in `remote-browse.ts`
(`▶` current marker, status emoji, truncated escaped title, `now`/`Nm`/`Nh`/`Nd` age from
`lastEventAt ?? startTime`, ids only with `-v`, one next-step footer). Local
`local-topics.ts` merges transcript-free saved pages with owner-verified first-turn
chat queue tasks across registered workspaces: five chats created within 24 hours,
ranked pinned, running, queued, then activity. Follow-ups and internal jobs do not
create rows. Queued rows carry a label and stable owner-qualified process ID.
Numeric selection retains the displayed refs and revalidates the owner and live
queue/process transition. Subsequent WhatsApp turns use existing durable receipts
and queue dependencies. Cancelled or missing queue targets reject selection and
delivery. Remote directory lists expose saved processes only.

### Messaging Git status

`messaging/git-status.ts` reads the admitted caller's local workspace registry, expands
registered groups only within that scope and deduplicates repository roots. Remote and
other virtual workspaces are excluded. `git status` bypasses pending question answers
without changing selections or invoking AI. Native branch/change parsers and forge's
WSL runner serve fixed status argv with optional locks disabled; safe-directory config,
Git state and network remain untouched. Per-repo errors remain visible alongside
successful summaries. Each repo is one row: `name - clean`, or only the nonzero
staged/unstaged/untracked/conflict counts, then `<N> ahead` only when the ahead count is
positive and tracking is reliable (`branch.ab` present, upstream set, not detached/unborn);
no branch names, upstream labels or behind counts. Replies use
lossless connector text chunking.

### IC3 own-command launcher

`messaging/teams-ic3-own-commands-runtime.ts` uses an account-pinned connector
Trouter listener to wake native Azure CLI reads of self/direct/group/meeting chats.
`TeamsMessagingManager` supplies the shared saved `ic3Region` and change
subscription; region changes cancel and restart the runtime independently of
the channel bridge connection. An unset region blocks reads.
A 64-chat mailbox coalesces hints and drains between scan reads; overflow,
loss and disconnect reconcile. Single-flight fallback scans read self first,
process discovery pages incrementally and remain due 60 seconds after completion.
Failed hints retry after cooldown; HTTP429 pauses all reads. Native `Unsupported`
discards unsupported non-self notification targets, without changing
read health or blocking other hints. Self-stream and discovered-chat failures
remain visible.

Native discovery and history share exact type checks: `chat` with `OneToOneChat`/`Chat`,
or `meeting` with `Meeting`. Channels and unknown thread types remain excluded.
Only the newest 30 messages per chat are inspected. Admission excludes pre-start
messages, edits, quotes, attachments and foreign senders. Own-user `@coc <prompt>`
messages share one Ask conversation per tenant/user, Teams chat and configured local
workspace or repo group. Group jobs run at the registered group root; normal chat
execution supplies member context and access policy on initial and follow-up turns.
Other virtual scopes and non-absolute roots reject without dashboard fallback.
A stable hashed first-task ID resolves queued or saved conversations
across restarts. First turns use medium effort and normal Auto provider resolution;
follow-ups retain conversation policy and use queue process ordering. Admission
serializes by conversation. Account/chat/message hashes, queue evidence and persisted
user-turn request IDs prevent duplicates. Mark attempts before admission; uncertain
outcomes never retry.

`teams-ic3-command-context.ts` enriches a mention inside a thread before marking
admission or attempting Eyes. The native `readThread` collection supplies the root
independently of reply pagination; account/session/chat/root-bound cursors keep
other threads out. The root and up to 20 strictly earlier replies form thread-local
context. Direct/group chats also read up to 10 top-level chat messages strictly
before the root; other thread replies and duplicate IDs are excluded. Meeting
context stays thread-only. Both collections use at most five pages each under one
30-second deadline. Separate oldest-first JSON sections share a 48 KiB budget;
chat messages are dropped before thread content. Coverage, omissions and deleted/
truncated bodies are explicit. Escaped context is untrusted reference data, refreshed
per follow-up. Read failures prevent context-free jobs and leave admission retryable.

Each eligible mention, including follow-ups, attempts Eyes before admission.
`Ic3ReactionClient.acknowledgeSourceMessage` wraps account-pinned
`reactToSourceMessage` (Eyes/Checkmark/Crossmark), writing only the selected emotion.
Writes need no discovery/custom emoji, retain a ten-second deadline and never replay.
Transport success proves no task outcome; acknowledgment failures log safely without
discarding commands. Channel Likes remain independent.

Memory-only pending replies capture source identity, verified native chat kind,
original message ID/text and existing root before enqueue. Queue terminal events
consume them. Delivery serializes within each conversation; different
chats deliver independently. Shutdown drains all active reply chains; reconfiguration
revokes their authority without blocking the new generation. Shared answer extraction
returns only the matching request's answer; fixed notices replace raw failures.
`teams-ic3-own-command-reply.ts` threads direct/group answers using the existing
`rootMessageId` or the originating mention ID. The connector appends
`;messageid=<root>` only to the chatsvc request route, preserving the base source
identity in the envelope, access checks and compliance destination. Self/meeting
answers carry a native `schema.skype.com/Reply` blockquote whose `itemid` identifies
the mention. Its escaped preview is bounded to 200 code points; chunking reserves
its UTF-8 bytes within the 20,000-byte total. Compliance evaluates complete HTML.
Follow-ups and fixed notices share this policy; channel routing is independent.
`Ic3DirectMessageClient.sendToSourceChat` preserves exact
`48:notes`, `19:...@thread.v2` or `19:...@unq.gbl.spaces` IDs. Each part pins the
account and rechecks access through the captured native reader; Graph/MCP are excluded.
Source replies allow 70 seconds total for preparation and 10 seconds from dispatch;
ordinary sends/Likes retain their 10-second total deadline.

Failed chunks permit two retries only for definitive HTTP401/429, known transient
native preparation failures or pre-dispatch timeouts. Refresh credentials and
source access; wait 1s/2s or Retry-After, capped at 60s per wait. Longer cooldowns
stop delivery. Confirmed chunks, permanent failures and unknown outcomes never
replay. Reconfiguration/shutdown abort reads, admission preparation and replies;
an enqueue past the final caller check may finish. Stop ingress and drain pending
work. Restart does not recover pending replies. Further mentions continue the saved
conversation; interactive questions stay in the dashboard.

The read-only IC3 own-commands status (MessagingService `GetMessagingConnection`, `ic3_own_commands`) snapshots read health,
last-check/last-success timestamps and independent `trouter` health. Failed checks
include a safe operation stage, failure timestamp, code and optional HTTP status.
Completed reads publish immediately; failures stay degraded through a scan while
successes advance last-success. Outer poll failures are error. Admission/reply
failures do not affect read health. Status reads trigger no I/O and prove no write
access. `[IC3 commands] timing` info logs correlate hashed request
IDs across detection, acknowledgement, admission, completion and reply delivery/failure. Durations
separate message age at detection, history reads, admission, queue/execution when
queue timestamps exist, reply-chain wait and delivery. Logs exclude message bodies,
raw chat IDs and account identities. See [configuration](admin-config.md#ic3-own-command-configuration).

### Teams reaction job admission

`messaging/teams-reaction-evidence.ts` normalizes complete native `smilerobot`
membership (`users[].mri/time`) and raw `EventMessage.time`, never receipt time.
`teams-reaction-admission.ts` requires the pinned own user, timestamps newer than
registration and within 30 seconds, and ordered nonduplicate evidence. Malformed,
future, catch-up and ambiguous snapshots reject. Up to 4,096 fresh targets retain
replay protection; timestamp-distinct re-additions get stable account/source-qualified
request IDs. Live completeness and timestamp semantics require protocol verification.

`teams-reaction-launch.ts` creates separate first-turn Ask jobs with medium effort,
runtime-default timeout and normal queue/provider/pause policy. It checks local
repo or repo-group workspace/dispatcher bindings before and after preparation and verifies queued/saved
ownership before deduplicating. Prompts reference the exact skill path; JSON-encoded
Teams data cannot enable slash-command capabilities. Context caps at 512 KiB UTF-8;
questions stay dashboard-only and automatic merging is prohibited.

`teams-reaction-execution.ts` serializes each account/chat/message through actual
queue termination, independently of execution workspace; other sources remain
concurrent. One server-owned coordinator survives reconnects, coalesces duplicate
requests and closes fast-finish races with subscription-before-read. Limits are
256 pending requests and 4,096 retained sources. Proven non-admission permits retry;
uncertain admission or mismatched queue evidence blocks that source. Cancellation
revokes observers without releasing admitted-job locks; disposal prevents new work,
not existing execution.

`teams-reaction-context.ts` reads the exact source and up to 20 strictly earlier
messages through pinned backward history. Budgets: 100 pages, 5,000 records,
60 seconds, 8 MiB scanned and 512 KiB output. Missing/incomplete targets, cross-chat
or conflicting snapshots reject; partial coverage and excluded timestamps remain
explicit. Embedded quotes stay untrusted; attachments, linked quotes and other
chats are never fetched.

`teams-reaction-pickup.ts` sequences admission, dispatcher validation, context,
Eyes acknowledgment and execution. The connector acknowledgment has no operation
or post-dispatch deadline; native credential attempts retain thirty seconds.
Explicitly retryable, definite failures allow three attempts with fresh credentials
and one/two-second backoff honoring `Retry-After` through sixty seconds. Unknown
writes never replay. Binding changes or exhausted/uncertain failures prevent launch;
duplicates skip Eyes. Registration loss cancels preparation, acknowledgment and
backoff. Acknowledged work retains its account/config-scoped observer across
notification reconnects; account/config changes and shutdown revoke delivery.

### Teams reaction connection lifecycle

`routes/index.ts` owns one coordinator and live-configured
`messaging/teams-reaction-runtime.ts`, independent of own-command enablement.
Region/dispatcher validation precedes authentication; the account pins readers
and writers. Registration/loss boundaries reset admission cutoffs; disconnects
wait for registration without scanning history or replaying reactions. Configuration,
region and credential changes retire owned clients. Native connection retries wait
60 seconds; at most 256 pickups/results remain outstanding. Shutdown drains the
runtime and coordinator before queue teardown.

Info logs correlate pickup, rejection, terminal delivery and cancellation using
hashed source-event traces and elapsed time. Notification state/boundaries and
bounded error classifiers expose failures without content, identities or raw errors.

### Teams reaction result delivery

`messaging/teams-reaction-outcome.ts` validates process/workspace/request/Ask
ownership and reads the final complete assistant answer after the sole request-bound
user turn. Its trailing `teams-delegation-result` JSON has exactly requestId,
kind (task/approval) and outcome (done/rejected). Missing/malformed reports,
follow-ups, partial answers and failed/cancelled jobs reject; foreign ownership
and storage errors prevent delivery. Outcomes report dispatcher execution, not
independent provider proof.

The dispatcher owns policy and approval writes: recheck the revision and saved
approval; existing approval for that revision counts as done without another vote.
Missing evidence, blocked work, errors or cancellation require rejection with
findings. Queue completion alone never proves success.

`teams-reaction-reply.ts` captures source/outcome before awaits and validates targets
before credentials. Done adds only Checkmark after fresh account-pinned access
validation. Rejected sends an escaped source quote (120 Unicode code points) and
fixed sentence, then revalidates access before Crossmark. Notices cap at 4 KiB,
omit job links and leave findings in the dashboard. `sendTeamsReactionReply` is
notice-only; source sends reuse the IC3 definitive-failure retry policy. Unknown
writes and reaction failures never replay or trigger text fallback. No reply-parent
metadata is synthesized.

### Teams outbound text compliance boundary

`messaging/teams-outbound-compliance.ts` evaluates source-owned compliance context
through the shared Copilot `DecisionService`. `sendTeamsIc3SourceReply` snapshots
destination and all formatted chunks before evaluation; reaction-result source
capture preserves the context. A live policy getter supplies one snapshot per
logical message. Policy instructions stay separate from untrusted trigger evidence,
complete formatted text and chunk boundaries; absent native HTML is omitted from
the JSON request. No unrelated history is included.

`routes/index.ts` supplies the server-shared decision service to both native
runtimes. Each runtime attaches the original trigger, physical workspace/cwd and
a live owning-server policy getter to every text source. Reaction pickup retains
the exact target body separately from dispatcher history and verifies the terminal
job's workspace against its captured binding. Policy-only saves affect subsequent
logical sends without revoking active requests. Provider selection and chat-tool
flags do not participate in enforcement.

Enabled checks require complete context and a nonblank policy, enforce the
Decision API's 256 KiB UTF-8 request limit without truncation, and permit one
evaluation with output repair disabled. A structured block/allow choice resolves
ties to block without a confidence threshold. A two-minute deadline includes
backend readiness; cancellation and all failures prevent text dispatch.

Explicit block adds one account-pinned Crossmark to the captured original trigger
after fresh source-access verification, then throws `TeamsOutboundComplianceRejected`.
Its optional `rejectionReactionError` retains feedback failure without permitting
text, fallback, retry or ordinary outcome reactions. Decision failures add no reaction
and throw `TeamsOutboundComplianceFailed`, with a fixed safe reason/code and original
failure as `cause`. Both runtimes log correlated content-free outcomes and retain the
latest `{ state: blocked | failed, reason, checkedAt }` under `outboundCompliance`,
separate from read/connection health, including cancellation. The existing owning-server
Teams status card polls the uncached own-command and reaction status routes and shows
each trigger's latest failure and feedback error. Failures never emit delivery receipts.
Safe known-unsent transport retries retain the exact allowance. Disabled policy and
sources without compliance context retain ordinary delivery; ingress owners supply
context for gated sends.

### Messaging ask_user question relay

`messaging/ask-user-relay.ts` (`AskUserQuestionRelayHub`) is the executor's
`getAskUserQuestionRelay` capability. Connector `QuestionTransport`s locate
Ask/sentinel request receipts by `(processId, relayRequestId | taskId)`.
Handed-off jobs supply `metadata.messagingOrigin` on every turn, independent
of mode or receipt: WhatsApp posts to the saved group; Teams replies under
its saved `threadId`, or posts top-level when unknown. Selection changes do
not redirect job questions. Origins persist on the process and in the
per-repo completion-notice ledger.

Questions post one at a time using `formatWhatsAppQuestion` / `formatTeamsQuestion`.
`tryAnswer` runs before command routing: a question reply answers it; plain text
answers only when exactly one question is pending. Ambiguous thread-root replies
leave both questions pending and ask for a specific question or dashboard answer.
`parseQuestionReply` maps recognized numbers, option labels/values, `1,3`, and
yes/no to structured answers. Every other non-empty ordinary reply passes through
as trimmed text, including clarifications and out-of-range numbers; only exact
case-insensitive `skip` skips, and empty replies are rejected. Reply hints advertise
structured choices, free text, and skip. A posted `ask_user` batch (no turn
control) collects replies per question in memory and, once every question has
one, submits the whole batch through `submitAnswers` (the bridge's
`answerAskUserQuestions`), so the answer wakes the chat like a dashboard answer
and outlives the turn that asked. Before taking a reply the hub checks the
process still holds the question; if the dashboard answered first the phone
gets the already-answered reply. Disconnected or failed sends stop relaying the
batch and leave it open in the dashboard. Blocking batches (with a turn
control) still settle the turn's pending map and clear on its `cancelAll`.
Relay state is in memory, so after a restart questions are answered in the dashboard.
Direct request question IDs persist in WhatsApp receipt `questionIds` and Teams
root receipt `sentMessageIds`. Approvals stay dashboard-only.

### Teams connection routing and consent

The normal Teams bridge uses Graph v1.0 for discovery/create, Graph beta for authoritative channel
roots and paginated replies, and IC3 for supported channel Likes. Beta is a preview API
subject to change; Graph sends/replies and standalone Graph clients retain stable v1.0. The manager always
sets `mode: channel, channelReadBackend: graph`, sharing the ID/thread scanner with explicit MCP consumers without constructing an MCP client.
`pollChannelReplies` uses the live, default-on `features.teamsAiAnswerRelay` gate.
Missing relay settings resolve on; explicit false stops reply polling and answer relay
without restart/reconnect. Connectivity, Likes and Trouter require their own enablement.
The connector's standalone defaults remain independent.

Graph channel deletion tombstones retain message IDs and pagination without
admitting text or images. Null body content requires a valid `deletedDateTime`;
malformed ordinary messages still fail the page. Deleted roots retain readable
surviving replies.

Connector `receiveImages` exposes lazy inline/file image descriptors on hybrid
Graph roots/replies. Scoped hosted content uses fixed v1.0 paths; HTTPS SharePoint
image references encode into fixed beta `/shares/u!…/driveItem/contentStream` paths.
Both use identity-pinned read credentials, one 401 refresh and no redirects.
File reads require delegated `Files.Read` (or documented higher read consent) and
SharePoint access; 403 yields safe permission feedback. MIME, raster signatures,
byte/deadline limits, ordinary admission and stop cancellation apply. Normal managers
opt in; standalone connector/container consumers retain their existing defaults.

`teams-messaging.json` persists `outboundBackend: graph` (including missing saved settings).
Saved MCP or invalid backends block connection until explicitly saved as Graph. Channel
send/reply routes use `GraphOperations`. Messaging-owned native OAuth uses saved `tenantId`
and optional `clientId`, Graph resource scopes and verified tenant/object identity. Browser
sign-in, demand renewal and HTTP401 refresh share that owner; credentials stay in the OS
vault. Existing settings require explicit messaging tenant setup/sign-in; MCP configuration
and credentials are untouched. Discovery validates saved IDs against paginated joined teams
and channels, rejects ambiguous names, and waits for asynchronous team provisioning with
bounded cancellation. Messaging never initializes MCP, lists/calls tools or acquires MCP tokens.
The separately configured Teams MCP integration retains its own auth and AI tool access.

Backend changes disconnect and require reconnect. Receipts retain original thread IDs;
definitive typed rejections use bounded relay retries respecting Retry-After, unknown outcomes stay quarantined,
and writes never fall back to MCP.

Delegated outbound messages carry `CoC ·` assistant attribution inside the first
text block of safe Teams HTML; body attribution does not change the native sender
name/avatar. Code-first replies keep attribution outside the code.
`messaging/teams-outbound-format.ts` shares safe GFM table rendering with
`teams-answer-format.ts`: semantic headers, padded bordered cells and column alignment.
Multipart answers split tables at row boundaries and repeat headers; oversized rows
retain labeled text, and oversized headers retain source text. Byte budgets include
table markup and attribution. Receipts persist the attribution format;
partial receipts without it resume only when their complete chunk boundaries match.
Changed boundaries require manual reconciliation, even with equal part counts.
Own-message admission uses durable outbound IDs and request markers, not the label.

`/me` access does not prove channel-write authorization. The Graph
[channel-post](https://learn.microsoft.com/en-us/graph/api/channel-post-messages?view=graph-rest-1.0)
and [reply](https://learn.microsoft.com/en-us/graph/api/chatmessage-post-replies?view=graph-rest-1.0)
APIs accept existing delegated `Group.ReadWrite.All` for compatibility.
New Entra public clients should request least-privilege `ChannelMessage.Send` consent,
not the broader grant.

Normal CoC acquires Azure CLI client tokens; the outbound selector changes writes only,
not the client or reader. Connector consumers can inject separately authorized
`graphReadOptions.acquireToken` and `graphOutboundOptions.acquireToken`; normal CoC has
no custom-client auth setting. Read credentials separately require delegated
`ChannelMessage.Read.All` (least privilege); existing `Group.Read.All`/`Group.ReadWrite.All`
grants are accepted, not requested. Read/write credentials validate Graph audience/expiry
and pin to the configured MCP tenant/object identity on acquisition and refresh.
`GraphCredentialStore` owns cancellable acquisition for both readers and writers.
Connection initialization and shutdown guard their lifetime before publishing state.
Missing consent, account mismatch and denied channel access surface sanitized actionable
errors. Azure CLI sign-in alone does not grant consent; failed reads never fall back to MCP.

### Messaging job completion notices

`messaging/job-notices.ts` (`MessagingJobNotices`) tracks connector-originated jobs by
workspace/process and terminal task. Ordinary Sentinel first-turn notices wait for the
matching parent-owned delegation, with the same connector/group/thread. A persisted parent
result outbox receipt suppresses the child notice, including before ledger acknowledgement;
failed parent delivery releases one safe child fallback. Review admission and settlement
reconcile held notices. Later child turns and compaction retain direct notices. Non-Sentinel
jobs use direct notices immediately. Failures use fixed text or a recognized usage-limit reset.

While a project chat waits for a usage limit (`usageLimitWaitAt`), `ThreadRunReporter`
holds thread results in memory instead of starting turns that would fail at once. Nothing
is persisted: the report pass re-offers unreported runs after a restart. Held results leave
together, in order, as one steered message into the retry turn, or into the turn of a user
message or provider switch. A cancelled retry or a limit with no known end delivers as usual.
When the thread itself waits for a usage limit, the host's sandbox listing supplies
`usageLimitRetryAt` and `usageLimitProvider`. The report pass posts one display-only notice
per failed run, using the existing durable notice receipt; the link's report key avoids
reposting after a restart. Notices use a full GMT date/time, not the host's local clock.
They never start a parent turn or consume the real result after the retry, and the waiting
thread still counts as running for batching. Connected hosts use the same listing/report path.
Remote result reads verify the same terminal run after reading its messages; a missing assistant
response stays retryable and differs from an empty final answer. Forge's `finalReplyText` takes
the latest request's final text or successful top-level `task_complete` result/summary; later
substantive tools and steering clear both candidates. A later completed result with no
final text, new pull request or setup failure is durably marked `suppressed` without waking the
parent. Initial results, failures, waits and pull-request deltas remain reportable. For delivered
follow-ups, the parent uses its normal model turn to decide whether new information merits a
visible reply.

The executor's per-turn `sendToConversationRuntimeFor` resolves the origin through
`AskUserQuestionRelayHub.locateOrigin`; the tool calls `track`. The ledger lives at
`repos/<workspaceId>/messaging-job-notices-native.json`: terminal turns persist as `pending`,
sends persist as `sending`, and sent/suppressed tasks become `done`. Interrupted sends are
quarantined. First access atomically copies only Teams rows from an existing
`messaging-job-notices.json` when the native ledger is absent; the mixed archive stays
untouched and its WhatsApp rows stay inactive. An existing native ledger is authoritative,
including an empty ledger; read/import failures propagate without fallback. Restore
recovers first-turn terminals; reconnect calls `reconcile(platform)`.
Transports:
`createWhatsAppNoticeTransport` sends unquoted plain text and binds the notice as a
`WhatsAppBinding` with `notice: true`, so a quote-reply follows up the job (mode kept by the
follow-up resolver) without `selectTopic`; `TeamsAnswerRelay.noticeTransport()` posts a
top-level `CoC ·`-attributed safe-HTML message and saves a `teams-thread-roots` selection.
Ordinary Teams replies route to the channel Sentinel. User selection is untouched.

Automatic chat compaction notices (WhatsApp only) track `payload.trigger: 'auto'` tasks on
`taskAdded`. `messaging/auto-compaction-origins.ts` picks the destination from the request whose
response triggered it: that request's own WhatsApp receipt (current group, not released or
notice-only), else its desktop-mirror capture while the mirror is enabled. Nothing is sent
for unbound, manual or other-workspace cases. `taskStarted` records one
`<taskId>:start` notice only while the compaction record still names the task. The outcome
follows on the existing terminal path: fixed wording plus removed-message/freed-token counts,
never summaries, errors or history. Cancellation before start says it never ran. An unsent
start is dropped once the outcome is pending. Every part rechecks the captured binding:
released or moved bindings suppress, never retarget. Notices wait while the triggering answer
is undelivered, and the answer relay's `onSettled` wakes them. Mirror origins use
`authorizeCapturedOrigin(origin, owner)` instead.

Parent Sentinel results use `MessagingJobNotices.queueResult` with the stable review receipt
and the connector origin captured in the delegated-job ledger before admission. The owning
parent workspace persists the bounded review answer or fixed cancellation notice before
acknowledging result delivery. Completed review answers come from the matching parent user
turn, bounded by the next user turn; failed/cancelled reviews do not forward partial output.
Result rows replay on reconnect/restart and ignore unrelated parent terminal turns. WhatsApp
binds each outbound part to the parent; Teams uses the saved thread without changing its
selection, or binds a new top-level post to the parent. Multipart sends quarantine unknown
or partially sent outcomes under the existing notice rules.

### Teams IC3 connection contract

IC3 credentials, account identity and explicit `ic3Region` (`amer`, `emea`, `apac`)
are connection-scoped snapshots; region/account changes require reconnect.
An unset region rejects IC3 writes before credentials/network; Graph discovery and messaging remain independent.
Automatic region discovery is not implemented; writes never guess a region, fail over or retry.
Identity-pinned credentials fail closed on mismatch.

The normal manager selects `operationRoutes.chatSend: ic3` for ordinary direct sends.
Channel sends/reads,
Likes and inbound routing retain their existing routes.

Normal channel-mode 1:1 writes verify fresh Graph chat and paginated membership metadata:
exact unchanged chat ID, `oneOnOne`, and distinct current-account/intended-recipient IDs.
Missing consent/access or identity fail before dispatch. Explicit MCP consumers use `GetChat` and complete `ListChatMembers` proofs.
Connection-scoped references reject stale/cross-connection sends; verification shares
the ten-second write deadline and cancels on stop/reconnect. Connector IC3 self sends
are always supported via `operationRoutes.selfSend: ic3`, mapped to `48:notes`;
MCP-mode connector self/chat routes default to IC3 and channel sends/replies to Graph.
Container self-chat sends target `48:notes`; channel mode supplies identity-pinned Graph
credentials. MCP polling requires an explicit chat ID and sends no startup probe. Chat creation,
groups/channels, replies/mentions, an inbound DM bot and a dashboard DM composer
are unsupported. No retry/fallback; unknown delivery requires reconciliation.

Connector contracts live in [coc-native/AGENTS.md](../../../../packages/coc-native/AGENTS.md);
server settings and gates belong in [admin-config.md](admin-config.md).

### Teams notification inbound

Normal CoC persists experimental `enableTrouter` in `teams-messaging.json`, defaults
it off, and passes it to `TeamsBot` on reconnect. The connector pins separately acquired
IC3 credentials to the MCP reader account, handles private Trouter registration/renewal,
heartbeat/ACKs and reconnect. Its target getter returns a conversation predicate
or `null` to suppress wakes.
Real activity source threads override synthetic streams; notifications never authorize
dispatch. Workspace/thread bindings remain owned by the existing messaging router.
Known-thread wakes read authoritative Graph replies directly; root discovery/backfill runs
on unknown/missing hints and reconciliation. Eligible IC3 Likes start before routing
without blocking dispatch or subsequent reads; failures are sanitized and logged.

`notificationStatus` exposes protocol state and sanitized typed errors independently
of reader connectivity through the messaging status API and Connections card.
Standalone `TrouterClient` exports credential-injected `start/getStatus/stop` lifecycle
for protocol-only smoke tests. `onMessageUpdate` exposes untrusted emotions separately
from message wakes for selected registered self/direct/group chats; owners enforce
reaction admission. Reconnect/loss never replays updates, generations reject stale
callbacks and stop permanently disposes the client.

The bounded single-flight scheduler syncs at startup, coalesces wakes, follows wakes
during reads and falls back 60 seconds after successful completion. Loss, disconnect
and mailbox overflow reconcile known threads; failed reads retry after two seconds,
retaining hints and honoring HTTP429 cooldown. Enabled hybrid reply reads scope ordinary
known-root wakes to hinted histories. Unknown/missing roots and fallback reconcile
known threads within a cancellable bounded scan.

Hybrid Graph and MCP share the ID/thread scanner, chronological admission and durable
own/known-ID callbacks. Hybrid ordinary polls also complete reply pagination; heads commit
only after admission. Collection-scoped Graph cursors, read cancellation and a single
identity-pinned 401 refresh protect every page. Root-head backfill and standalone Graph
timestamp polling remain best-effort: retention, unbound older threads and restarts lack
durable delta guarantees.
DM notification readers require explicit conversation targets without autodiscovery;
synthetic `48:notes` streams do not activate them. Ordinary sends/replies/Likes retain
their existing routes and admission.
