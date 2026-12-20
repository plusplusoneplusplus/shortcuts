# Streaming & Real-Time Architecture

CoC uses three browser↔server channels plus a WebSocket tunnel for container↔agent
communication.

| Channel | Direction | Purpose | Lifecycle |
|---------|-----------|---------|-----------|
| REST (HTTP) | Browser → Server | Commands (start chat, update settings, CRUD) | Per-request |
| SSE (HTTP) | Server → Browser | Per-process token streaming | Open while viewing a chat, closes on `done` |
| WebSocket | Server ↔ Browser | Global real-time notifications | Persistent (dashboard lifetime) |

## SSE infrastructure

### Shared frames and writers

`coc-native` owns server-side frame parsing; `coc-shared/sse` keeps the dashboard's TypeScript parser with Rust-generated frame types. `parseSseBlock` joins `data:` lines with newlines, removes leading
whitespace using `trimStart`, preserves trailing whitespace and empty data, and ignores
blocks without data. `parseSseBuffer` accepts LF/CRLF delimiters and returns complete
frames plus the unconsumed `rest`. Metadata fields are optional; comments and `retry:`
lines are ignored. The MCP connection tester explicitly parses its final unterminated
block at HTTP EOF. Native/browser boundary tests preserve UTF-16 strings, optional metadata and every split delimiter.

`SSE_HEADERS` and `writeSseHeaders` set the stream content type, no-cache, keep-alive,
and disabled proxy buffering. `writeNamedEvent` emits named JSON events;
`writeDataEvent` emits data-only JSON for storage consumers. CoC imports the writers through
`server/shared/sse-writer.ts`; the container imports forge directly. Both writers return
false on destroyed/ended responses and true for successful writes even under backpressure.
Data-only writes catch write errors; named writes propagate them. Header flushing belongs
to each endpoint.

### Fetch consumers and contract coverage

The SPA's `react/utils/readSseStream.ts` wraps `parseSseBuffer` in an async generator,
preserves split UTF-8 characters, and releases the reader lock on completion or error.
Early consumer returns cancel the reader; an unterminated final frame is dropped. Storage
and task generation consume complete frames and own their existing payload dispatch. Raw `EventSource` chat hooks keep their own reconnection and
replay behavior.

`coc-client/test/realtime/sse.test.ts` compares actual `ProcessSseClient` listener names
against server `writeNamedEvent` literals, including its separate `done` listener.
The server preserves `pipeline-phase/progress` → `workflow-phase/progress` wire names.
Process SSE, server integration, task generation, and storage suites use
`coc/test/helpers/sse-test-utils.ts` to decode JSON through forge. Container relay tests pin both named and unnamed JSON envelopes.

The standalone Teams MCP client in `coc-native` extracts its last JSON-RPC data line
locally. That connector package has no forge dependency and sits outside the shared SSE surface.

## SSE (per-process)

The browser opens `EventSource("GET /api/processes/{processId}/stream")`; the server replies
`Content-Type: text/event-stream` and holds the connection open, streaming tokens, tool calls,
and status for ONE process. It closes when the process completes or the browser navigates away.
Under HTTP/1.1 each SSE is its own TCP connection; under HTTP/2 they multiplex.

The dashboard now reads this stream over RPC: `api/chatStream.ts` `openChatStream` opens
`EventService.Watch` with a chat subscription `{activity: true}` (`warmOnly` for the warm dot)
and returns an EventSource-like object, so `useChatSSE` / `useWarmClientStatus` keep their
`addEventListener(kind, …)` handlers. Each `ChatActivity {kind, data}` is one SSE event. Both
transports run `streamChatActivity` (`streaming/sse-handler.ts`) through a sink, so the events
match; `rpc/chat-activity.ts` adapts the sink to the RPC stream. The SSE route stays until the
chat REST reads are deleted.

Native light-chat Watch subscriptions receive `Chat.pendingQuestions` independently of
message parts, on initial connection and subsequent changes. Questions are actionable even
when their assistant turn is not in the loaded page. Follow-up questions use the canonical
running assistant turn index, not the number of retained turns. Light sensitive-input
projections have no editable field and direct the user to the desktop app.

Warm-only subscriptions with an explicit provider read only the process header
and check workspace ownership before opening. Without a provider, a light history
page supplies the latest accepted user attribution without the stored prompt/result.
Neither path flushes or replays conversation content.

`api/pageWatch.ts` owns page-local Watch connections: one list lane (changes,
files, messaging and permitted browser notifications) and one chat lane (activity
and warm status) per server/fetch scope, at most 32 distinct targets per lane.
Equivalent list targets share a subscription; every chat reader (including warm
status) gets its own subscription so late views receive the initial snapshot.
Overflow logs and leaves the consumer's
existing refresh path active instead of throwing. Chat switches do not restart lists.
Membership changes open the replacement before closing the old request; each target
switches on its first new event or the new heartbeat. Chat handoffs instead wait
for that reader's conversation snapshot (or initial warm status), since the
stream heartbeat precedes asynchronous chat setup. Retained readers see no
disconnect or extra `synced`. A failed replacement leaves the old request alive.
On the replacement's suppressed `synced`, an internal resync callback invalidates
change-driven lists, runs the normal connect listeners and rescans the explorer:
the old server subscription may have
buffered/coalesced deltas already included in the replacement's initial version.
Messages refresh on startup reconcile, including replacement subscriptions.
Notifications from both sources remain accepted until old close; stable
Notification tags collapse handoff duplicates. Chat snapshots replace history,
old-source events are ignored after cutover, and abandoned view streams cannot
append tool events.

After 30 seconds hidden, a page drops chat/list subscriptions except notifications
when browser permission is granted (never desktop). Permission changes start/stop
that subscription. Visibility return reconnects and resyncs authoritative snapshots,
lists, files and messages; it is not replay of transient hidden-period events.
Disposal cancels requests/retries. Tabs still share HTTP/1.1's per-origin limit;
the hidden grace and brief handoff overlap can temporarily consume the six slots.

`chunk` events carry token-sized deltas. Each provider asks for them: Claude sets
`includePartialMessages` and `ClaudePartialTextStream` turns main-agent `stream_event` text
deltas into chunks, then skips the finished message's already-streamed text. Copilot sessions get
`streaming: true` whenever `onStreamingChunk` is set, which enables `assistant.message_delta`.
OpenCode forwards `message.part.updated` text `delta`s, and ACP forwards `agent_message_chunk`.
Executors persist the partial turn every 5 s or 400 chunks. Live text reaches the browser through SSE only.

The `conversation-snapshot` carries persisted turns, the authoritative `activeProviderSession`,
and separate `runningTurn` provider/segment attribution for an in-flight response. Executors
emit `provider-session` with the reported binding and assistant turn index when the SDK creates
or resumes a session. `useChatSSE` mirrors bindings into task/process details and attributes
only that streaming assistant, preserving historical turns. Accepted switches use the running
user's provider while the outgoing binding remains active; pending choices cannot relabel the response.

Snapshots include available context totals/breakdown for reconnect indicators.
`handleProcessStream` validates workspace ownership before headers and after the running-process
flush. With bot identification enabled, snapshots include safe `botControl` or explicit null,
including processes with empty turns.

### Steering rendering boundaries

Accepted steering keeps one logical assistant turn and inserts a `steering` timeline marker
with `steeringId`, UTF-16 `contentOffset`, `timelineIndex`, `eventOffset`, and timestamp. The owning executor
reserves its position before provider dispatch, exposes it only on success, and waits for
pending acknowledgements before its final snapshot. Queued and rejected steering adds no marker.

The steered user turn carries the same marker, `optimisticId`, and `steered: true`; SQLite
derives the latter fields from that user marker without schema changes. HTTP acknowledgements
and `message-steering` SSE carry `{turnIndex, boundary, userTurn}` for idempotent reconciliation
when chunks or reconnect snapshots arrive first. These boundaries change presentation only.
`timelineIndex` includes earlier accepted markers; `eventOffset` counts preceding entries
excluding content and steering, so clients can insert out-of-order acknowledgements using
`contentOffset` and `eventOffset` without requiring earlier markers.

### Paged conversation snapshots

Snapshots always use bounded
`getProcessHistory(processId, workspaceId, { limit: PAGE_TURNS })` reads on connect
and after `requestFlush`. Rust owns `PAGE_TURNS`; native and dashboard constants are generated from the built addon. They contain the latest 30 turns (31 when
pairing requires it), `totalTurns`, `oldestTurnIndex`, `hasMore`, and
`historyRevision`, including empty conversations. Provider/segment attribution,
`runningTurn`, bot control, context tokens, pending questions and live events keep
their existing meanings.

The owner hint is `workspace`; enabled streams also accept `workspaceId`.
Warm-only enabled streams use the bounded process lookup but emit only warm status
and heartbeats. Live output never triggers another history read or persisted text
replay. Each connection captures the gate at opening.

**Why per-process?** Selective subscription — a browser receives heavy token data only for the
chat it is viewing, instead of every tab being flooded with every process's output.

### Warm-status SSE (`?warm=1`)

`GET /api/processes/{processId}/stream?warm=1&provider={provider}` (`streamWarmStatusOnly` in
`streaming/sse-handler.ts`) drives the composer's conversation-warm dot. Unlike the main
stream it sends no conversation snapshot, relays only `warm_status` frames, and stays open
across terminal process status — the dominant case is a finished chat whose provider client is
still parked warm.

The optional concrete provider selects a confirmed pending follow-up provider; otherwise
the stream resolves the latest accepted user-turn provider and then the active binding.
On connect it (1) subscribes to process output, (2) registers interest with the
`WarmStatusBridge` under `makeWarmKey(provider, processId)`, then (3) reads
`warmBridge.getCurrentStatus(provider, processId, cwd)` →
`service.getWarmStatus({ warmKey: processId, workingDirectory: cwd })` and sends it as an
**initial `warm_status` snapshot** (`{ status: 'cold' | 'warming' | 'warm' | 'active' }`)
before the first heartbeat. Subscribing before the snapshot read closes the gap where a
transition could fire between registration and listener attachment. The snapshot makes an
already-warm chat show the dot immediately; `cold` snapshots are sent too (useful after
reconnects, unsupported providers, TTL expiry, or restart). A transition racing the snapshot
can duplicate a frame — harmless, since the SPA assigns status idempotently.
`getCurrentStatus` returns `cold` for providers without `getWarmStatus` (e.g. Claude).
Bridge events carry their provider and each stream filters other providers sharing the
same process id, preserving `(provider, processId)` isolation during a switch.

### Background-task replay on connect

`BackgroundTasksRegistry` (`streaming/background-tasks-registry.ts`, module singleton) holds
the latest `BackgroundTasksInfo` per processId. `BaseExecutor.buildBackgroundTaskHandler`
records each snapshot there before emitting the live `background-tasks` process event; a
snapshot with `backgroundTotalActive === 0` deletes the entry, so "no entry" and "nothing
active" are the same state. `ChatBaseExecutor` and `FollowUpExecutor` clear the entry in their
turn `finally`, covering the drain-cap abort that never emits a settle.

`handleProcessStream` replays that snapshot as a `background-tasks` frame on connect, so a
reload or a late-opened chat sees the "waiting for background tasks" indicator instead of
nothing. The replay runs after the terminal-status early return (a finished process never gets
a stale indicator), and after the output subscribe, skipped when a live `background-tasks`
event already went out on this stream — the client is last-write-wins, so the older snapshot
must not overwrite it. Nothing is sent when there is no snapshot. The `?warm=1` stream returns
before all replay. State is in-memory on purpose: a turn cannot outlive the server process, so a
persisted snapshot could only ever be wrong after a restart.

### Commands left running after the turn

A turn can end (reply done, `ask_user` card posted) while a shell it started keeps running. The
provider reports such shells once at turn end with their PID (`BackgroundTasksInfo.afterTurn`;
only Copilot does, see the SDK wrapper reference). `buildBackgroundTaskHandler` puts them in
`BackgroundCommandsTracker` (same module, singleton `backgroundCommandsTracker`) instead of the
replay registry, emitting no live event. `finalizeChatTurn` then writes the residual line
("Reply finished · still running: …") as the finished chat's live status instead of clearing it.
The `background-commands:sweep` scheduler job (5s, only while something is tracked) drops
commands whose PID exited (`process.kill(pid, 0)`), and `watchBackgroundCommandStatus`
(`processes/background-command-status.ts`) rewrites or removes the line on idle chats; a
running chat's line belongs to its turn and is never touched. Tracking is in-memory, so startup
clears residual lines on non-running chats (`clearStaleBackgroundCommandStatus`).

While a chat has tracked commands: `Chat.background_commands` lists them and its `ChatState` is
WORKING unless a question makes it NEEDS_YOU; `Server.running_background_commands` counts them
across chats; `readRunningProcessIds` adds the chat to running work, so queue stats `running`
(what busy/drain/update checks read) count it. The dashboard shows a finished, non-cancelled chat
with a residual line as `residual` ("Finished · still running") with the line as its status.

## WebSocket (global events)

A single persistent connection opened when the dashboard loads, broadcasting lightweight
status/CRUD notifications about ALL processes and system state to synchronize every open tab.
SSE stays separate because routing token-by-token output for all running processes over this
channel would flood every tab.

### Bot-control read projections

Process summaries, scoped/aggregate queue snapshots, and SSE conversation snapshots use
`processes/bot-control-read-model.ts` under the owning server's live default-off
`features.botManagedConversations` gate. Public control is top-level
`BotControlPresentation`, never private `metadata.botControl`; links require separate
owning-binding authorization and current streaming callers omit them. Warm-only SSE
streams carry no control. Coc-client types process/queue events and
`ConversationSnapshotPayload`; per-clone transports preserve these safe fields.

Queue projection prefers current persisted ownership over admission provenance.
Workspace/control changes refresh affected rows; safe process-event fingerprints
avoid rereading queues on ordinary streaming updates. Async queue snapshots use
per-workspace and aggregate revisions to discard superseded reads and recheck the
gate before broadcast. Read failures produce content-free diagnostics without a
success-shaped snapshot. Disabled queue broadcasts remain synchronous and perform
no ownership reads.

### Conversation inventory invalidation

Chat executors broadcast `tool-inventory-changed` only after durable pending replacement
or an accepted capture write. The workspace-filtered message carries process ID,
opaque turn ID and pending/captured state, never descriptors or snapshot payloads.
SPA exact-owner observers invalidate lazy REST reads independently of transcript/status
changes, including automated continuations. Existing local/remote sockets publish these
notifications; standalone remote chat pop-outs own one remote event connection.
Reconnects invalidate open readers to recover missed boundaries.

### Per-clone global sockets

`useWebSocket` opens the page-origin global `/ws`. `RemoteCloneEventBridge`
(`coc-dashboard/src/react/features/remote-shell/`) opens one additional socket per online
remote server represented by a repository or repo group, deduplicated by `baseUrl`.
Its shared `onMessage` dispatcher carries that owner: scoped queue snapshots retain
the server/API source, while remote aggregates and process events cannot replace
page-origin aggregate queues or the local process index. Queue summaries retain
`processId` for resumed conversations. Per-process SSE uses `useChatSSE`/`cloneApiBase`.

ReposContext designates its local socket with `broadcastProcessUpdates`; only this
socket publishes `coc-local-ws-message` process snapshots. RemoteCloneEventBridge
publishes the existing `coc-remote-ws-message` envelope with its exact `baseUrl`.
The bot-presentation observer uses those owner-scoped events without adding sockets
or joining remote ownership through the page-origin process index; see
[spa/chat-conversation.md](spa/chat-conversation.md).

### Shared live-update socket

Dashboard listeners that are not the main process connection share one
reconnecting `/ws` socket per server URL (`coc-dashboard/src/react/api/realtimeSocket.ts`,
hook `useRealtime`): task and diff comment threads, diff comment counts and commit
totals, review comment lists and the File Explorer. The socket sends no `subscribe`,
so it receives every broadcast and each listener matches its own events. A listener
may hold a subscribe/unsubscribe frame pair (`subscribe-file`/`unsubscribe-file`,
`watch-explorer`/`unwatch-explorer`); frames are ref-counted per socket, re-sent on
reconnect, and the socket closes with its last listener. Do not open new `/ws`
sockets for live updates; add a listener instead.

### Explorer live updates

`explorer/explorerLiveSync.ts` keeps one channel per (owning server, workspace),
clone-routed and shared by every mounted Explorer for that workspace, holding a
`watch-explorer` frame on the shared socket. Watching adds `explorer-*` messages
and the watched workspaces' `git-changed` (the Explorer re-reads its Git
decorations) to whatever the connection's workspace filter already passes. The
server answers `explorer-watch-status { live }` and pushes
`explorer-changed { dirs, rescan }` to the sockets watching that workspace only
(`sendExplorerChanged`). A dropped socket is `live: false` until the re-sent watch
reports live again, which the Explorer treats as a rescan.
`repos/explorer-watcher.ts` reference-counts watches per workspace and holds one
recursive, gitignore-aware `NativeWatchService` subscription (ignoring
`node_modules`) while any socket watches; the last unwatch or disconnect ends it.
Changed paths become their parent directories (`''` = root); directory
create/delete/rename arrive as `rescan`. Without the native watcher the status is
`live: false` and the dashboard polls.

### Targeted dashboard discovery

`ProcessWebSocketServer.dashboardDiscovery` owns `DashboardDiscoveryRelay`.
`coc-client/dashboard-discovery.ts` defines read-only topology and title-search protocols.
`ReposContext` publishes visible repos, groups and cached offline rows through
`shared/dashboard-discovery/topology.ts`. Its opaque revision changes with selection,
labels, ownership, availability or endpoint routing; equivalent refreshes preserve it.
Unknown installation identities stay absent. Local rows use the local server label;
remote markers retain registry labels and transport kinds.

`ReposContext` observes page-origin identity through its explicit page-origin
client on mount and every local socket connection, with a five-second health
deadline. Only local repo/group rows receive that identity; unknown remote markers
stay unknown. Re-observation withdraws the prior identity, changing topology revision
and revoking pending reads. Failed/unidentified health keeps ownership unknown.
Cleanup and newer observations abort reads and suppress late publication even when
fetch ignores cancellation; diagnostics omit transport details.

`useWebSocket`'s designated local socket and `RemoteCloneEventBridge`'s existing
remote sockets host `createDashboardDiscoverySocketRelay`. Only the socket owning
the exact selected workspace advertises its raw workspace and document focus.
No desktop bridge is required. Scope withdrawal, owner/revision changes, socket
errors/close and shutdown revoke pending reads. Focus-only changes preserve them.
The server selects the most recently focused matching socket.

Requests carry a random ID, raw owner workspace and selected revision. Replies
must come from that exact socket. Producers reject stale/foreign scopes and project
labels, identity, repo/group type, transport and availability without private routes.
Known duplicate installation/workspace aliases coalesce, preferring an online row.
The relay validates at most 2,000 bounded rows, rejecting endpoint fields and duplicate
known identities. Observations do not verify destination ownership. Abort and the
10-second deadline forward cancellation and release state. Messages bypass global
broadcasts/container forwarding; failures expose generic errors without connection details.

`searchChats(ownerWorkspaceId, query, signal)` uses the same selected socket and
revision with distinct chat request/result kinds. Queries snapshot a durable
server/workspace target, literal title, limit (1–100) and nonnegative offset.
Results pin that target and project labels, transport, verification, total count
before pagination and process/title pairs. Validation rejects incomplete pages,
identity mismatches, duplicate process IDs, nonmatching titles and extra fields.
Metadata is bounded to 512 characters and displayed titles to 4,096. Verification
describes producer observations, not independent server-side ownership proof.

The SPA's `shared/dashboard-discovery/chat-search.ts` selects a visible route by
exact durable target, preferring online aliases over offline ones. It pins
that route/revision, checks live health identity before each 200-row summaries
page and after scanning, and matches custom/generated/preview titles before
output pagination. Counts, complete pages and unique IDs must remain consistent;
failures discard partial matches. `processes.summaries` accepts cancellation.

`chat-cache.ts` persists complete verified title inventories under
`coc-dashboard-chat-cache:` plus the JSON server/workspace tuple, with an in-memory
mirror for unavailable browser storage. Entries contain version, exact target,
full row count and process/title pairs; reads reject malformed, truncated or duplicate
rows. Offline visible targets search only their exact inventory and return unverified
metadata with full match counts and current labels. Aliases/endpoints stay out of
storage; reconnect scans replace inventories only after final identity verification.

Socket cancellation, topology changes, close and disposal abort pending reads
and suppress delayed replies; focus updates preserve them. Unknown identities,
uncached offline targets and failed online reads are unavailable without fallback.
The search tool consumes this relay through its invoking owner's late-bound getter.

### Targeted desktop browser control

`ProcessWebSocketServer.browserControl` implements `BrowserControlRuntime` through
`streaming/browser-control-relay.ts`. Its injected live enabled getter defaults to
false. Desktop sockets advertise a concrete wire workspace and focus transitions;
commands target the most recently focused capable socket for that workspace.
Absent clients fail immediately. Commands and replies are correlated by request
id and socket identity, outside global broadcasts and container forwarding.

Requests carry `id`, `workspaceId`, `processId`, `command` and the server-owned
`selectedTab` separately. Each pending call has a 30-second deadline. Abort and
timeout forward `browser-command-cancel`; socket close, capability withdrawal and
workspace changes reject pending calls. Invalid, foreign and stale replies are
ignored. Disabling admission allows an already admitted request to finish.
The SPA forwards structured requests through preload, not raw debugger messages;
desktop ownership and tab validation are described in [spa/shell.md](spa/shell.md).

Reviewed demo turns carry a server-bound input restriction before dispatch;
see [browser-demos.md](browser-demos.md) for admission and lifecycle contracts.

Site approval rides the same socket. The SPA sends `browser-navigation-check
{checkId, workspaceId, processId, turnId, url}`; checks are tied to the active
turn (not a command), and a socket not serving it gets `allow:false`. Allowed or
exempt sites answer at once with `browser-navigation-decision {checkId, allow}`;
otherwise the server pushes `browser-navigation-prompt {prompt}` to that socket and
pauses the conversation's pending action timers. Only that socket's
`browser-navigation-answer {checkId, answer: once|always|deny}` is accepted;
once/always also settle other held prompts for the site, and
`browser-navigation-prompt-cleared` retracts the card. Turn finish/abort and socket
drop deny; turning the flag off allows.

## Cross-Origin Policy (REST + WS) — loopback only

The SPA may talk directly to a *different* CoC server forwarded at
`http://127.0.0.1:{localPort}` — same host, different port, so cross-origin. Both the REST CORS
layer and the WS upgrade path allow cross-origin access **from loopback origins only**:

- `isLoopbackOrigin(origin)` (`packages/coc/src/server/shared/cors.ts`) is the single shared
  predicate: hostname `localhost`, `127.0.0.1`, or `::1`, scheme `http`/`https`, any port.
  Everything else is rejected — other hostnames, non-http(s) schemes, look-alikes such as
  `attacker.localhost.evil.com`, private LAN IPs.
- REST: `applyCorsHeaders()` reflects the request `Origin` only when allowed and **never emits
  `Access-Control-Allow-Origin: *`**. Disallowed origins get no ACAO header. Same-origin and
  no-`Origin` requests are unaffected.
- WS: `attachWebSocketUpgradeHandler()` (`streaming/websocket.ts`) calls
  `isWebSocketOriginAllowed()` before dispatching `/ws` or `/ws/terminal`. A non-loopback
  `Origin` gets `403 Forbidden` and a destroyed socket; a missing `Origin` (non-browser client)
  is allowed.
- Always-on for loopback origins.

## Internal Architecture (single Node.js process)

Everything runs in one Node.js process; LLM API calls are async network I/O, not CPU-bound.

### Event producers

| Producer | What it does |
|----------|-------------|
| **Executors** (chat, autopilot, ralph, plan, follow-up) | Call the LLM API, receive streaming tokens, update process state |
| **REST route handlers** (work-items, turns, admin) | Handle browser requests, modify the DB, notify clients |
| **File system watchers** (`fs.watch`) | Detect disk changes (tasks, workflows, templates, notes) |
| **Queue bridge** | Manages the task queue state machine (drain events) |

### ProcessStore — two event channels

`forge/src/process-event-bus.ts` owns the per-process output channel.
`createProcessEventBus()` returns closure-bound methods used by both persistent stores
and spread into CoC's in-memory store. Each store owns its emitter map. Subscribing,
emitting chunks, and emitting arbitrary events create emitters on demand;
`emitProcessComplete` notifies listeners then deletes the emitter. Generic
`emitProcessEvent({ type: 'complete', ... })` keeps the emitter. Unsubscribing targets
the original subscription even if the process ID has acquired a fresh emitter.

```
ProcessStore
├── onProcessOutput(processId, event)   → per-process token/tool streaming
│   Events: chunk, tool-start, tool-complete, tool-failed, tool-progress,
│           permission-request, suggestions, ask-user, canvas-updated, pad-updated,
│           status, done
│
└── onProcessChange(event)              → process lifecycle (global)
    Events: process-added, process-updated, process-removed
```

### WebSocket broadcast catalog

`wsServer.broadcastProcessEvent()` is called from `ProcessStore.onProcessChange` (via
`websocket-infrastructure.ts`) and directly from routes, watchers, the bridge, and executors.

| Event Type | Sender |
|---|---|
| `process-added` / `process-updated` / `process-removed` | store.onProcessChange → websocket-infrastructure |
| `tool-inventory-changed` | ChatBaseExecutor after durable pending/capture writes |
| `drain-start/progress/complete/timeout` | Queue bridge → websocket-infrastructure |
| `tasks-changed`, `workflows-changed`, `templates-changed` | watcher-infrastructure, routes/index |
| `notes-changed` | watcher-infrastructure |
| `git-changed` | `broadcastGitChanged()` |
| `workspace-topology-changed` | workspace register/update/delete routes |
| `server-topology-changed` | remote-server registry and connection routes |
| `work-item-added` / `work-item-removed` | work-item-crud-ops (added also from work-item-execution-ops) |
| `work-item-updated` | work-item-crud-ops, plan-ops, execution-ops |
| `turn-pinned` / `turn-archived` | turn-actions-handler |
| `memory-promoted` / `memory-promotion-failed` | auto-promote, memory-promote-executor |
| `server-restarting`, `config-changed` | admin-handler |
| `diff-comment-updated` | diff comment kind (`createDiffCommentKind`) via the shared comment routes and resolve-comments-executor |
| `canvas-updated` | `CanvasUpdateNotifier` — the single fanout every canvas mutation (user save, capability, Kusto create/run) goes through. It emits this WS event AND a ProcessStore/SSE update on the canvas's `processId`; no route emits either on its own. Optional `refreshOnly` reaches both channels and preserves panel selection/visibility while mounted views reconcile |

## Data flow — standalone mode

```
LLM API (external)
  → Executor (receives tokens via HTTP streaming)
    → store.emitProcessEvent(processId, {type:'chunk', content:'...'})
      → ProcessStore.onProcessOutput → SSE handler → browser HTTP response
      → ProcessStore.onProcessChange → wsServer.broadcastProcessEvent() → browser WebSocket
```

## Key Files

| File | Role |
|------|------|
| `packages/coc/src/server/streaming/sse-handler.ts` | SSE endpoint, subscribes to `store.onProcessOutput` |
| `packages/coc/src/server/streaming/websocket.ts` | `ProcessWebSocketServer`, `broadcastProcessEvent()` |
| `packages/coc/src/server/infrastructure/websocket-infrastructure.ts` | Wires `store.onProcessChange` and the queue bridge → wsServer |
| `packages/coc/src/server/infrastructure/watcher-infrastructure.ts` | File watchers → wsServer |
| `packages/coc-dashboard/src/react/hooks/useWebSocket.ts` | SPA WebSocket hook |
| `packages/coc-dashboard/src/react/features/chat/hooks/useChatSSE.ts` | SPA SSE hook |
