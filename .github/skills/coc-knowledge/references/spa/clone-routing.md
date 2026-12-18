# Dashboard SPA — Clone routing

The transport layer under the remote-first shell: how a REST call or WebSocket for a
workspace reaches the server that owns it, and which seam each feature wires into. The
shell UI that surfaces these workspaces is [remote-shell.md](remote-shell.md).

## The rule for every call site

**A workspace-scoped or process-scoped API call must resolve its client from the
workspace: `getCocClientForWorkspace(workspaceId)` outside React, `useCocClient(ref)`
inside it. Never `getSpaCocClient()`, `fetchApi`, or a bare relative `/api/...` URL.**

Loopback viewers talk directly to each remote's SSH-forwarded origin
(`http://127.0.0.1:<localPort>`). Non-loopback viewers (LAN or Tailscale) use
`dashboardRemoteBaseUrl` to reach the same endpoint through the page origin's
`/remote/<encoded-endpoint>` relay. Owner URLs and clone keys remain unchanged;
RPC, health reads and WebSockets retain the relay prefix.
Capability probes (paging, Style and provider switching) and model catalogs use
the same transport mapping without changing their owner-keyed caches.
The relay accepts only current registered endpoints, checks same-origin requests, strips local credentials,
and streams responses with cancellation. It runs inside phone authorization,
which also checks the inner path and refuses remote pairing/device admin.
CORS and SSH bind addresses stay unchanged.

`ChatService.ListMessages` applies its optional raw `workspace_id` to compact and
full history pages; an explicit mismatch is not found. Omitted scope keeps the
chat-id lookup for clients that do not have a workspace.

A remote workspace id is a plain `ws-v2-...` id with no `remote:` marker on the wire, so a
mis-routed call looks perfectly valid to the local server and simply misses:

- Routes that start with `resolveWorkspaceOrFail` 404, and the feature reports a generic
  failure — "Could not create folder" for a folder create sent to the local server.
- Routes that only validate the id **shape** answer 200 against the wrong host's data,
  which is worse: an empty list read as "nothing here", or a write landing on local disk.

Both clients fall back safely: `getCocClientForWorkspace(undefined)` and an unknown id
return the default page-origin client, so routing a local workspace through the registry
is byte-for-byte the old behavior. There is no reason to leave a workspace-scoped call
site unrouted.

When a hook does not already receive a `workspaceId`, thread it in from the caller rather
than reaching for the default client — that is what `useChatFolderAssignment` does.

## Clone routing primitives

A remote clone's REST and WebSocket traffic is routed to its server's `baseUrl` through
opt-in primitives; the default `getSpaCocClient()` singleton and the
repos-list/git-info aggregation stay on the page origin.

| Primitive | Behavior |
|---|---|
| `getCocClientFor(baseUrl?)` (`api/cocClient.ts`) | Default singleton when omitted, else a per-`baseUrl`-cached `CocClient` whose REST (`/api` base) and `events` WebSocket target that origin |
| `resolveCloneBaseUrl(ref, repos)` (`repos/cloneRouting.ts`) | Maps a workspace object, workspace id, or clone key to its remote `baseUrl` (`undefined` when local) |
| `resolveCloneRoute(ref)` (`repos/cloneRegistry.ts`) | Classifies a registry target as local, resolved remote, or unresolved remote so strict consumers do not treat a missing remote endpoint as local |
| `resolveDashboardChatReference(reference, signal)` (`shared/dashboard-discovery/chat-reference.ts`) | Resolves durable server/workspace/process identity against current topology, preferring an online alias, then brackets an exact-chat metadata read with health identity checks. Detail ownership requires `process.metadata.workspaceId`, exact process ID and chat type. Listed workspaces return a clone-qualified chat href. Hidden or released sandbox workspaces return an explicit owner for `DashboardChatReferenceRoute` to display through `WorkspaceChatView` read-only, without selecting or restoring a checkout. Topology changes revoke that view. Missing, denied, purged, offline/unknown/replaced targets and stale or cancelled reads reject without another-owner fallback. Callers own deadlines. `parseDashboardChatReference` decodes the public `#chat-references/` path. |
| `cloneWsUrl(path, baseUrl?)` (`api/wsUrl.ts`) | With a `baseUrl`, derives `ws(s)://{host:port}{path}` (http→ws, https→wss) keeping path and query verbatim; without one, reproduces `window.location` behavior |

The shared `/ws` process-event stream (`useWebSocket` → `getSpaCocClient().events`) is
already baseUrl-aware through the SDK's `buildWebSocketUrl`.

### Clone registry

`repos/cloneRegistry.ts` is the seam: a module-level `cloneKey → baseUrl` map plus a
`workspaceId → cloneKeys` index for remote workspaces only, populated on every repo
refresh by `aggregateRemoteWorkspaces` via `registerCloneBaseUrls` (full replace,
covering online **and** cached/offline rows; cleared when the flag is off or the registry
is unavailable).

Remote markers carry
`remote.cloneKey = remote:${encodeURIComponent(serverId)}:${encodeURIComponent(workspaceId)}`.
`repos/cloneIdentity.ts` centralizes clone-key build/parse, selection ids, and path-only
fallback resolution: a `#repos/ws-*` link that no longer matches a registered workspace
is matched by its root-path hash to the migrated local workspace, or to a single
unambiguous remote clone key. Unique remote workspace ids resolve directly; when cached
rows collide, `ReposContext` records the selected clone key with
`setActiveCloneForRouting(...)` so bare workspace-id calls from the selected `RepoDetail`
reach the chosen server.

The registry exposes:

- `lookupCloneBaseUrl(workspaceIdOrCloneKey)`
- `getCocClientForWorkspace(id)` — `getCocClientFor(lookupCloneBaseUrl(id))`, falling
  back to `getSpaCocClient()` for a local or unknown id
- `cloneApiBase(id)` — absolute remote REST base for hand-built URLs such as the
  `EventSource` process stream
- `cloneWsUrlForWorkspace(path, id)`
- `remoteCloneApiBase(id)` — same, but `undefined` for a local id, so call sites
  hard-coding a relative `/api/...` URL (NoteEditor image URLs) keep that literal locally
- `hasWorkspaceRouteForBaseUrl(workspaceId, baseUrl)` /
  `activateWorkspaceRouteForBaseUrl(workspaceId, baseUrl)` — verify, then bind, a
  colliding bare member id to the exact registered clone on a repo group's owner;
  verification happens before dock mutation and activation after the dirty-edit guard,
  so failure or cancel cannot fall through locally or partially switch state
- `requestForWorkspace(id, url, options?)` — clone-routed analog of `requestSpaApi`
  fetching a **relative** api path against the clone, with the same
  `toSpaCocRequestOptions` and error translation

The routing hooks `useResolveCloneBaseUrl()`, `useCocClient(ref?)`, and
`useCloneWsUrl(ref?)` resolve a bare workspace id through this registry with no
`ReposContext` dependency, so they are safe in deep per-tab components and unit tests; a
workspace **object** resolves from its own marker. `useCocClient` and `useCloneWsUrl`
read the endpoint through `useCloneBaseUrl(ref)`, a `useSyncExternalStore` subscription
over `subscribeCloneBaseUrl`, so a caller re-renders when its route resolves after first
paint (remote aggregation finishing late), when the active clone key disambiguates a
shared id, or when a route is dropped.

### Aggregated group conversation owners

Group and member conversations mount under `WorkspaceOwnerContext` with a raw
workspace id, concrete selection, resolved endpoint and optional member root.
Clone hooks prefer the matching subtree owner, including explicit local ownership,
without changing registry aliases; `useCocClient` also honors an explicitly supplied
owner client. Shared Settings uses that seam for pinned, guarded requests
([Settings lifecycle](shell.md#workspace-notes-and-settings)). Unresolved remote groups cannot mount a native
chat tab. Member detail remounts transports on owner/endpoint changes.

Main/warm streams, queued polling, follow-ups and preferences share that owner.
Quick-ask and source file/tree reads use the same client; path resolution keeps
only the owner's server candidates and exact member root. Wire payloads keep
raw workspace ids; conversation caches and drafts use owner-qualified keys.
Scoped popouts carry their endpoint and `ownerKey` through URL/channel messages;
floating entries retain the same owner context and separate state key from raw
task id, keeping equal ids on different servers independent.

Long-lived language transports subscribe to the registry rather than resolving
only once. Their cache identity is `(workspaceId, concrete clone route,
editingSessionId)`: the clone route chooses the socket origin, while the plain
workspace id stays in `/ws/language-server` and `coc-file://` payloads for the
owning host. An unresolved concrete remote key is unavailable and cannot fall
through to the page origin. Endpoint refresh replaces the socket and replays the
clone's own document buffers on the new connection.

Explorer file panes receive the selected clone route directly. Unified-panel
file descriptors persist that route with the owning workspace id, use it as the
owner part of tab identity, and forward it through cross-file language
navigation. Repo-group panels derive member routes from the concrete server that
owns the group. Open tabs therefore keep their original socket, document store,
and blob loader even when the dock target or selected clone changes.
The shared Monaco setup explicitly registers its mouse definition contribution,
so Ctrl/Cmd-click and F12 use the same clone-scoped provider and editor opener.
Explorer tree caches, persisted view state, tab sessions, search buffers, dirty
tracking, and deep links use that route as their owner key; local clones retain
their existing bare-workspace keys.
Tree loading, file and content search, content replacement, Quick Open, Exact
Open, and OS reveal also receive the concrete route while sending the plain
workspace id to the owning host.
Permanent deletion additionally checks `resolveCloneRoute` before dispatch;
unresolved remote owners never reach the page-origin client.
`useExplorerDeleteEnabled` reads the default-off capability from the owning
server and drops superseded probes. Dirty/save admission and deletion cleanup
use the same owner-qualified keys, including physical repo-group members;
the window-local protection contract is in `features/repo-detail/AGENTS.md`.
The tracked-content overlay derives a member-specific route from the group
owner's route, refreshes group membership, and preflights the file before it
creates a preview tab. An unresolved remote route is reported inline and never
falls through to the local origin.
`WorkspaceTabsCluster` reselects a remote clone by its clone key when changing a
sub-tab, while local clones keep the existing in-place tab switch.

**No-local-fallthrough guarantee.** A selected remote clone's clone key, or its bare
workspace id when unique or active-disambiguated, resolves to its `baseUrl`, so its
clone-scoped REST and WS never hit the default local client. Because cached and offline
rows are registered too, an offline-selected clone still resolves to its last-known
`baseUrl` — degrading to empty or cached UI, never a silent local call.

### Path→workspace resolution must fold remote rows back in

`ReposContext` dispatches only the **local** `listWorkspaces()` result into `AppContext`;
remote workspaces merge into the repos list only. Any surface resolving a clicked file
path — the docked source canvas and its tree, the note editor, the floating
markdown-review dialog — must go through `repos/workspacesWithRemote.ts`:
`useWorkspacesWithRemote()` inside `<ReposProvider>`, or the non-hook
`withRemoteWorkspaces(workspaces)` above it (App.tsx's `coc-open-markdown-review`
handler), reading the module-level `getRemoteWorkspacesSnapshot()` published by
`aggregateRemoteWorkspaces`. Skipping this makes a remote `.md` link resolve to no
workspace.

Both NoteEditorIO adapters (`tasks/TasksNoteEditorIO.ts`,
`tasks/WorkspaceFileNoteEditorIO.ts`) route load/save/upload through
the optional concrete tab route, rejecting unresolved remote owners; ordinary
callers retain `getCocClientForWorkspace(workspaceId)`. Image URLs use the same
owning server. Source-link resolution filters workspaces to the originating
chat's server before path matching and group probing.

### Project file links on another server

A project's files live in `<dataDir>/repos/<groupId>/files/` on the server that
owns the project, so chats name them by that server's absolute path.
`shared/project-files/projectFileLinks.ts` maps such a path to the project row
(server + project id) whose files folder holds it, using the aggregated remote
project rows (`getRemoteGroupWorkspacesSnapshot`). Content attributed to a server
(a thread result row carries `data-file-link-server` from
`ThreadResultReport.thread.serverIdentity`) resolves only against that server and
errors instead of opening a local file. A remote-clone chat stays on its server.
A local chat keeps local paths local and routes elsewhere only on one unique
match; more than one is reported as ambiguous. `ChatDetail` opens a match as a
read-only preview tab on the owner's clone key, or a source canvas with
`routingRef`; hover previews use the same rule. Offline owners fail closed.

## Per-feature wiring

Report artifact markers resolve durable server identities through topology's server
observations, including hosts whose closed sandbox workspace is not listed. They
use a source-owned client rather than the parent chat's clone; see
[artifact ownership](artifacts.md#project-threads-artifacts).

Wiring sits at the per-feature hook or service seam where a `workspaceId` is already the
input.

| Seam | Call sites |
|---|---|
| `useCocClient(workspaceId)` (React) | `useGitInfo`; `TerminalView`; `ChatDetail` (all `processes`/`queue`/`notes`/`canvases`/`skills` calls); `RepoSchedulesTab` (schedule CRUD, notes-git status); `WorkItemSection`; `WorkItemHierarchyTree`; `WorkItemExecuteDialog`; `PullRequestsTab` (list); `NativeCliSessionsPanel` (native CLI sessions read off `workspace.rootPath` on the host machine) |
| `getCocClientForWorkspace(workspaceId)` (non-React services) | `explorerApi.*`; `notesApi.*`; `useRecentSkills`; the chat-folder hooks `useChatFolders`, `useChatFolderMutations`, `useChatFolderAssignment`; `queue/hooks/pinArchiveApi` |
| Inline registry use — `requestForWorkspace` for raw fetches, `getCocClientForWorkspace` for typed calls | `EnqueueDialog` (`/summary`, the skill list via `listSkills(client, repoId)` in `features/skills/skillExtensions`, `queue.enqueue`, `recordSkillUsage`); `RepoSettingsTab` (instructions via `repoInstructionsApi(client)` over SettingService, processes, description PATCH, Agent Skills via its injected `useWorkspaceSkillsController` resolver, and MCP policy via its injected `useWorkspaceMcpConfigController` resolver); `useWorkspaceMcpConfigController` (the MCP config read plus every `enabledMcpServers` / `enabledMcpTools` write over ExtensionService via `mcpExtensions(client)`, serialized per workspace); `useMcpServerInspectorController` (tool discovery, server detail, add/update/migrate/delete, and — via `cloneApiBase` — the `mcpAuthApi` sign-in start and its status poller, so an OAuth token lands on the host owning the repo); `RepoDetail` (work-items badge preview); `WorkItemsTab` (commit file list); `BranchPickerModal` |

`EnqueueDialog`'s Workspace dropdown merges local `appState.workspaces` with remote
workspaces from `ReposContext.repos` (`useReposOptional`, filtered by
`isRemoteWorkspace`); remote rows are labeled `name [serverLabel]` and disabled with an
`(offline)` suffix when `remote.offline`. Selecting one routes the enqueue to its server
through the same seam — no enqueue-path logic is remote-specific.

`explorerApi.tree` drops `.git` folders at every depth (`withoutGitFolders`),
so the Explorer tree and the panel breadcrumb never list Git metadata.

### QuickOpen searches on the server

`QuickOpen` (Ctrl+P) fetches nothing on open. It debounces keystrokes
(`SEARCH_DEBOUNCE_MS`, 40ms) into a single aborted-on-change
`explorerApi.searchFiles` call and renders the server's ranking as-is.
`paletteQuery` separates a positive safe trailing `filename:line` target using
the source-link parser; Windows drive prefixes and invalid suffixes remain
search text. Selection carries the current line through the existing pinned
editor navigation, including repeat jumps and delayed mounts. Retained rows
from a different filename query cannot navigate until its search answers.

The typed repo-group equivalent is `repoGroupService.searchRepoGroupFiles`, which selects
`getCocClientFor(groupBaseUrl).explorer.searchRepoGroupFiles`. The group owner's
explicit base URL chooses that transport; a result member's workspace id is identity
only and never permits local fallback. Highlighting uses the `indices` each result
carries — the positions the scorer actually matched — via `splitIndices` +
`highlightMatches`, so the highlight cannot disagree with the ranking.

**Do not reintroduce a bulk `listFiles` fetch or client-side `rankFuzzyMatches`:** on a
large repo the path list is multiple megabytes and matching it on the render thread
stalls typing. `ExactOpen` uses the same server-search shape.

### Ralph

Ralph source routing is transient and exact. `RepoDetail` threads its clone-qualified
selection ID through Activity, direct-goal, and Notes launch surfaces; `PopOutChatShell`
mounts `ReposProvider` and passes its parsed clone base URL as the source fallback.
`RalphStartPanel` resolves that source against the current targets before reading
`/fs/blob?path=...`, so an unresolved remote source cannot fall through to the local API;
which launch route it then picks is [../ralph-launch.md](../ralph-launch.md). Direct-goal
launches forward `folderPath` and `workingDirectory` only on an exact source-target
match. Remote server IDs and effective URLs stay in component state and are never
persisted into process or Ralph session data.

The Ralph workflow pane routes its whole data flow to the clone: the journal read
(`useRalphSessionView` → `workspaces.ralphSession`) via
`getCocClientForWorkspace(workspaceId)`, the continue/new-loop/resume mutations
(`RalphWorkflowPaneContainer` / `RalphWorkflowPane`) via `useCocClient(workspaceId)`.
The bare local singleton 404s a remote-only session as "Ralph session not found".

### Chat lists, queued details, and chat folders

`queue/hooks/pinArchiveApi` (pin/unpin, archive/unarchive, and their batch forms) takes a
`workspaceId` and routes through `getCocClientForWorkspace(workspaceId)`.

`PendingTaskInfoPanel` routes resolved prompts and `QueuedTaskProvider` through
`useQueueDetailsOwner`: subtree owner, explicit source, then registry. Explicit local
owners stay local; unresolved remotes fail closed. `GET/PATCH /api/queue/:id/provider`
requires raw `workspace`; GET returns available providers plus enabled Auto. PATCH
changes independent queued Ask/Autopilot first turns, rechecking membership after
validation. Queue events persist and broadcast provider/config changes; tiers remap
through the selected provider, while Auto resolves at execution. Owner changes discard
pending UI results.

Chat-folder hooks route through `getCocClientForWorkspace(workspaceId)`: `useChatFolders` (the list fetch),
`useChatFolderMembership` (the `processId -> folderId` read, a workspace-scoped
`processes.summaries` fetch), `useChatFolderMutations` (create / rename / recolor /
reorder / delete / undo), and `useChatFolderAssignment` (`setProcessFolder`,
`setProcessFolderBatch`).
`useChatFolderAssignment` takes `workspaceId` as an option purely to route — its own work
is process-scoped — and `ChatListPane` passes the same id its sibling folder hooks get.
The folder routes begin with `resolveWorkspaceOrFail`, so a local-origin call for a remote
workspace 404s: the create surfaces "Could not create folder", and the list fetch's catch
keeps the previous list, leaving the Folders section silently empty.

### Chat selection keys and rail job openers

Router, `RepoChatTab`, repo/group panel hosts and inline openers share
`selectedTaskIdByRepo[routeId]`, where the route id is the concrete clone key for
a remote owner and the workspace id for a local owner. Selection never mirrors
into a remote owner's bare workspace key. Explicit chat routes retain their
requested process through failed reachability probes so ChatDetail can display
the owning read error; unresolved remote owners skip local probes. Reloads,
history and Sentinel returns use this same identity.

`SentinelTodoConversationReferences` and hosted Sentinel assistant response links
verify durable references through `resolveDashboardChatReference` before navigation
starts the shared To-do excursion. Ten-second deadlines and navigation/owner/unmount
cancellation suppress late results; failures retain the current chat with retry
guidance. Display labels and unverified badges are metadata only; opening never
writes ledger or parent state. Reference and Back-focus keys qualify owner identity.

`useSentinelResponseLinks` admits plain response Markdown chat links and the same
chat's delegated-result Open job anchors. Card routes come from the owner-validated
delivery, so they skip the process read but keep owner qualification. Standard
repo/group/member routes verify exact process, type and workspace on the concrete
owner; remote sources qualify bare repo routes with their server. Artifact, external,
user-turn and modified/new-tab links retain their handlers. Existing excursions keep
the first origin while visiting linked chats, sharing the origin's remembered To-do
view and transient pinned tab. Displayed mode and hydrated ownership identify the
source Sentinel independently of its launch payload.

`dashboardRoutes` reserves `#chat-references/<server>/<workspace>/<process>`
without dispatching selection effects, including malformed links. Router renders
`DashboardChatReferenceRoute` for direct links/reloads before mounting workspace
content. It waits for topology/identity observations within one ten-second deadline,
verifies through the shared resolver, replaces the hash with the current concrete
clone href, and synchronously applies normal routing. Unavailable links offer Retry.
Topology changes revoke old reads; navigation, pagehide and unmount cancel them.
Late responses cannot select another workspace or chat.

Rail Open job links select through the tab's `selectTask`: pinned and Sentinel shortcuts
are portaled from the tab, and Running/Queued rows (`RailJobStatuses`, rendered by
`SplitWorkspacePanel`) use the `{ routeId, open }` the tab publishes via
`RailJobOpenerContext`. A row uses it only when `routeId` matches the preview's;
otherwise its owner-qualified href navigates.

### Activity and events

The Activity write path `useSendMessage` routes `processes.sendMessage` /
`promoteToRalph` through `getCocClientForWorkspace(workspaceId)`, and `useChatSSE` opens
its `EventSource` at `cloneApiBase(workspaceId)`.

Remote repo rows take git-info from the aggregator's batch call; the active-task list
still comes from the local queue WebSocket.

`RemoteCloneEventBridge` (`features/remote-shell/`, rendered inside `ReposProvider`)
mirrors the global `/ws` stream per online remote clone and feeds it into App's shared
`onMessage` — see [../streaming-architecture.md](../streaming-architecture.md). Without
it a remote task's `process-updated` never arrives and its sidebar row stays stuck
"running" while the per-process SSE shows the conversation completing.

### Provider quota

`shared/useAgentProvidersQuota` accepts a workspace or clone-qualified routing
target and resolves it through `cloneRegistry.resolveCloneRoute`. Local targets use
the page-origin client; resolved remote repos and repo groups use their registered
owner client; unresolved remote targets expose an error without issuing a local
request. The hook keys retained data, polling, and forced refreshes by owner
endpoint, clears data on owner changes, subscribes to topology updates, and ignores
late responses from a prior endpoint.

`StatusActions` passes the active selection id to the topbar/sidebar indicator.
`RepoChatTab` passes its clone-qualified source into `ChatListPane`, whose pause
pills and duration menus consume the same routed quota. The Admin AI Providers page
uses the page-origin administration client independently.

The terminal PTY socket (`useTerminalWebSocket`) resolves the clone baseUrl from the
registry and passes it into `cloneWsUrl`. Unified Terminal tabs carry their concrete
owner route through `TerminalView` and `TerminalPanel` to both REST and PTY calls;
explicit `null` selects page origin, while raw workspace IDs stay in API payloads.
Repo-group add requests use the dock target's workspace and owner route.
`TerminalPanel` captures native paste only inside its focused container, cancels
DOM/xterm event handlers, and passes only `text/plain` to xterm `paste()`, whose
`onData` uses the owning PTY route and read-only gate. Ctrl+V, Ctrl+Shift+V and
Cmd+V leave native paste enabled without async clipboard reads; Electron Edit
Paste/Paste and Match Style use that same event path. The terminal context menu
uses `readText()` and `paste()`; denied/unavailable clipboard reads cannot paste
from that menu. xterm preserves line breaks as terminal CRs and brackets text
when the session enables bracketed paste.
`TerminalView` owns exited-session restart
through the workspace-routed REST client, shared by the manual control and a plain
Enter keydown focused inside its active, read-only `TerminalPanel`. Restart admission
uses a synchronous per-tab guard. Transport closure and pasted input do not trigger
restart; failures use the existing terminal notice. The replacement attaches with
the server's preserved scrollback and restart configuration.
The `/ws` comment subscriptions
(`useTaskComments`, `git/hooks/use*Comments`) already route through `cloneWsUrl`.

### Git diff layer

`RepoGitTab` keys its body on `useCloneBaseUrl(workspaceId)`, so a route change
remounts the tab and every Git hook reloads against the new server; its hooks build
requests from the client they see on mount.

REST git calls go through `useCocClient(workspaceId)` in `WorkingTree`,
`WorkingTreeFileDiff`, `WorkingTreeAllComments`, the comment hooks (`useDiffComments`,
`useAllCommitComments`, `useFileCommentCounts`, `useCommitCommentTotals`), and the
review-chat/preference surfaces (`useCommitChatBinding`, `usePrChatBinding`,
`useFilesViewMode`, `CommitDetail`'s `git.commitDiffPath` builder); the matching `/ws`
subscriptions stay on `cloneWsUrl`.

The `DiffSource` factories (`createCommitDiffSource`, `createBranchRangeDiffSource`,
`createPrDiffSource` in `git/diff/diffSource.ts`) resolve their path-builder client via
`getCocClientForWorkspace(id)`; `fetchDiffFromSource(workspaceId, url)` and
`useCachedDiff` fetch the relative diff url through `requestForWorkspace`;
`useFileDiff(url, fullUrl?, workspaceId?)` threads the id from `FileDiffPanel`; and the
non-React `diffCommentApi` (`patchDiffComment`, `deleteDiffCommentById`) routes via
`getCocClientForWorkspace(wsId)`.

Git review URL builders accept `sourceSelectionId` separately from the raw
workspace and clone endpoint. RepoGitTab, CommitDetail, BranchRangeOverview and
PullRequestDetail serialize their concrete attachment owner and look up its
endpoint; explicit local owners stay on the page origin. `popoutGitReviewRoute`
preserves the owner and registers its concrete clone key before children render.
The registration guard includes that owner, even when two routes share an
endpoint. `PopOutGitReviewShell` forwards it through commit, PR and branch-range
adapters to `FileDiffPanel`. Payload workspace IDs stay raw; omitted owners retain
workspace-based lookup and attachment fallback.

### Notes, PDFs, and quick ask

`PdfQuickAskLayer`, `PdfRegionAskLayer`, and `NoteQuickAskLayer` call
`quickAskAnswer(workspaceId, …)` (features/chat/quick-ask/sideNoteRpc.ts), which
sends ChatService `SendMessage` with `side_note` on the workspace's own client.

The dangerous case is the routes that only validate the id **shape**:
Quick Ask (`SendMessage` with `side_note`, no chat) never looks the workspace up, so a
local-origin call runs the model on the **wrong host** with the wrong workspace's model
config. Side notes behave the same (`isValidWorkspaceId` only) — hence
`useQuickAskSidenotes` sends its ListMessages (`side_notes_only`), SendMessage and
DeleteMessage through `sideNoteRpc(workspaceId, owner)` rather than writing a
`{dataDir}/repos/<remote-id>/chat-sidenotes/<sha256(processId)>.json` tree to local
disk.

`NoteEditorIO`'s `imageApiUrl` / `localImageApiUrl` build their URLs from
a `notesApiBase(workspaceId)` helper (`cloneApiBase` when remote, the literal `/api` when
local) because those URLs are consumed by `<img src>` or `data-pdf-url`.
`noteMarkdown`'s `rewriteImageSrcToRelative` accepts an optional `scheme://host` prefix
on every pattern, so a remote clone's origin is never baked into the persisted `.md`.
