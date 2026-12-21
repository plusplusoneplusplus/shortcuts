# API (Connect RPC + remaining REST)

CoC's API is a set of Protobuf services served with Connect RPC. A few REST routes remain for raw bytes, file transfers, a bearer-token trigger and liveness. This file is the lookup catalog for both.

## Where things live

| What | Where |
|------|-------|
| Protos (the API reference; read the field comments) | `packages/coc-api/proto/coc/v1/*.proto` |
| Generated TypeScript (committed; `npm run generate -w packages/coc-api`, CI checks it is current) | `packages/coc-api/src/gen/` |
| Client transport | `createCocTransport` + `createCocClient` from `@plusplusoneplusplus/coc-api` |
| Server handlers (`ServiceImpl<typeof X>`, so every RPC is implemented) | `packages/coc/src/server/rpc/`; all services register in `rpc/register-services.ts` |
| Handler dependencies | `RpcRouteDeps` in `packages/coc/src/server/routes/index.ts` (one line per area) |
| Mock server (same protos, fixtures; `npm run mock-server`, `startMockCocServer`) | `packages/coc-api/src/mock/` |
| Shared id codecs and typed helpers (`automation-ids.ts`, `queue-ids.ts`, `comment-ids.ts`, `turns.ts`, ...) | `packages/coc-api/src/` |
| Dashboard wrappers and transport targeting | `packages/coc-dashboard/src/react/api/` |
| Browser-safe contracts and helpers | `packages/coc-shared/src/coc/` |
| Conformance suite (Node server and mock) | `packages/coc/test/conformance/` |

## Conventions

### Transport

Every RPC is `POST /rpc/coc.v1.<Service>/<Method>` (Connect JSON or binary). Server-streaming RPCs use the Connect streaming protocol over the same path. `/rpc` applies the REST CORS policy and answers preflights.

### Versioning and feature detection

`Server.api_version` is frozen at 29; do not bump it. Clients detect features by RPC name in `Server.methods` (from `ServerService.GetServer`, computed from the router) and by field presence. New fields take the next free number; a field is never renumbered or reused.

### Resource shape

Resources follow Get/List/Create/Update/Delete. `Update*` takes a `FieldMask`: paths are snake_case on the server and camelCase on the Connect JSON wire. Never put camelCase names in mask paths. Ids are opaque strings; encode and decode them only with the coc-api helpers (`encodeDocumentId`, `encodeAutomationId`, `decodeCommentId`, ...). `buf lint` (STANDARD) requires a unique request and response message per RPC.

### Errors

Errors use Connect codes. A not-found resource is `NOT_FOUND`; bad input is `INVALID_ARGUMENT`; a stale `base_revision` is `ABORTED`; a feature that is off or a state that forbids the call is `FAILED_PRECONDITION`. Handlers that wrap REST-era ops send the old status in the `coc-http-status` response header and an op code in `coc-error-code` (`HTTP_STATUS_HEADER`, `TURN_ACTION_ERROR_CODE_HEADER` in coc-api).

### Live updates

`EventService.Watch` multiplexes resource subscriptions, including Teams messaging events (see [EventService](#eventservice)). The chat, project and messaging handlers in `packages/coc-api/src/events.ts` feed those subscriptions internally.

### Tests

The dashboard loads per-area shims from `test/shims/*.ts`; a test's `client.<area>` fake wins, otherwise the shim falls back to a REST-shaped helper in `test/helpers/`. Server suites drive old wire shapes through RPC helpers such as `test/helpers/*-rpc-request.ts`. Connect reads are POSTs, so tests that assert "no writes" must exclude `/rpc/` URLs.

## Services

| Service | Proto | Handler | Covers |
|---------|-------|---------|--------|
| `ServerService` | `server.proto` (+ `remote_server.proto`, `device.proto`, `admin.proto` messages) | `rpc/server-service.ts` (+ `admin-service.ts`, `remote-server-service.ts`, `device-service.ts` method sets) | Server info (name, version, commit, identity, `methods`, `dashboard_build`, `chat_count`, `data_stats` and `voice` by read mask, `delegation` capabilities), restart, wipe data, log watch, remote CoC servers (CRUD, `validate_only` check, `RunRemoteServer` reconnect/restart, commit transfer), phone pairing and devices, `ListTokenUsage` and `ListTurnPerformance` stats, delegation admission and receipts, voice model (install, delete, transcribe), terminals |
| `ProjectService` | `project.proto` | `rpc/project-service.ts` | Projects (repo groups, `group-…` workspaces; pins, `sort_order`, `usage_limit_auto_retry`, `run_server_id`), repos (`ListRepos` with git summaries, `discover_path`, `access`, `badges`; `CreateRepo`/`UpdateRepo`/`DeleteRepo`), saved environments (`*SavedEnvironment*`), context items, chat folders, group placements, chat list state (pin order, read-at, unread counts) |
| `ChatService` | `chat.proto` | `rpc/chat-service.ts` | Chats and messages (see [ChatService](#chatservice)), queue (`GetQueue`/`UpdateQueue`), Ralph sessions, side-notes and Quick Ask, slash commands, prompt completion and recent prompts, chat groups, terminals, attachments |
| `EventService` | `event.proto` | `coc-api/src/events.ts` | `Watch`: one stream multiplexing subscriptions (see [EventService](#eventservice)) |
| `FileService` | `file.proto` | `rpc/file-service.ts` (+ `artifact-files.ts`, `task-files.ts`) | Files in roots (see [FileService](#fileservice)); roots, previews, text search/replace, reveal; artifact/canvas versions and `RunCanvas` |
| `GitService` | `git.proto` | `rpc/git-service.ts` | Status, diff, commits, compare, blame, branches, worktrees, revisions, patches, long operations, `Run` (stage, commit, push, pull, rebase, cherry-pick...), notes mirror; repo id may be `sandbox-<id>/<repo>` |
| `PullRequestService` | `pull_request.proto` | `rpc/pull-request-service.ts` | GitHub/ADO pull requests by repo id and number: list, detail, commits, checks and logs, reviewers, review threads and replies, reviews, diff (`full_context`, sides), auto-merge, merge, PR chats, review progress, recent PRs |
| `CommentService` | `comment.proto` | `rpc/comment-service.ts` | Inline comments on files, diffs, notes, tasks and artifacts (opaque ids via `comment-ids.ts`); counts are `ListComments` views (`COUNTS`, `TOTALS`), Ask AI is `CreateComment` of an AI reply (`parent_id` + `ask_ai`), `ResolveComments` is the one action (starts a chat). Stays its own service: comments are not only pull request diff comments |
| `AutomationService` | `automation.proto` | `rpc/automation-service.ts` | Schedules, chat crons and CI triggers as automations (`encodeAutomationId`), runs (`ListAutomationRuns`), dream cards (`ListDreamCards`/`UpdateDreamCard`), prompt refinement (`CreateAutomation` with `validate_only` + `refine_prompt`) |
| `WorkItemService` | `work_item.proto` | `rpc/work-item-service.ts` | Work items (`my_work` = My Work Today lists): views, plans, chat bindings, changes, `RunWorkItem` actions; calls the `work-items/work-item-*-ops.ts` functions |
| `ExtensionService` | `extension.proto` | `rpc/extension-service.ts` | Plugins and marketplaces, skills and skill folders, MCP servers (see [mcp-settings.md](mcp-settings.md#api-extensionservice)) and MCP sign-in requests, prompts (read-only), LLM tool policy, canvas extensions, language servers, agent providers (`provider:<id>`, `rpc/provider-extensions.ts`, messages in `provider.proto`: status, quota with `provider_quota`, models, enabled models, efforts and effort tiers by Update mask, SDK install, one-off `QueryModel`) |
| `SettingService` | `setting.proto` | `rpc/setting-service.ts` | Setting values by scope (server, user, workspace, project) through `GetSettings`/`UpdateSettings`, including typed keys kept outside the config files (`integrations.*`, `browser.approvedSites`, `accounts.rules`, `accounts.bindings.<host>`, `instructions.<mode>`, `tasks.*`; see `setting.proto`); accounts (`List`/`Create`/`Update` (`is_default`)/`DeleteAccount`) and their device-code sign-ins |
| `SandboxService` | `sandbox.proto` | `rpc/sandbox-service.ts` | Sandboxes this server hosts (list, get, create, `UpdateSandbox` state park/restore and repos, delete, capacity, PRs) and project sandbox threads (list, create, apply, delete) |
| `MessagingService` | `messaging.proto` | `rpc/messaging-service.ts` | Teams and WhatsApp: conversations, messages, reactions, `UpdateConversation` read/mute/notification state, connection and sign-in, groups, channel bindings, channels and posts |

### ChatService

Chats are processes. Global chats use `global-workspace-00`; project chats and threads use the group workspace; sandbox chats use `sandbox-<id>`. `Chat.run_location` identifies execution location. Messages are conversation turns (`t<turnIndex>`), with stable part IDs along the turn timeline. A message steered into a running reply sits where it arrived: the light ListMessages and WatchChat views split the reply at its steering markers (`rpc/steer-sections.ts`, the dashboard's `projectSteeringSections` rule), so the output after the steer is its own message `t<turnIndex>.<n>` after the steered user message, and a page is read back far enough to hold the reply its steered messages went into. Empty assistant messages (left-behind placeholders) are not listed. MESSAGE_VIEW_FULL stays one message per turn for the dashboard, which splits on its own.

A `/compact` result is a message with one `compaction` part; provider compaction is a part inside its turn. `Chat.compaction` holds the latest `/compact` run. Summary reads require scope, and conversation reads use `getProcessHistory` pages rather than loading the full transcript.

`ListCopilotCliSessions` / `ImportCopilotCliSession` (`copilot-cli-sessions/`) read the server machine's `~/.copilot/session-state` (honouring `COPILOT_HOME`), never writing it. Listing keeps only sessions with `client_name: github/cli` and a user message (CoC's own SDK sessions share the folder), minus sessions the repo already imported or ran; metadata is cached per session by file stamps. Import copies coc-native's `readCopilotSessionState` turns into an idle Copilot chat with `sdkSessionId` and `metadata.importedFrom`, so follow-ups resume the CLI session; one chat per repo and session.

### EventService

`Watch` accepts 1-32 subscriptions, each with a client ID and a `chats`, `chat`, `projects`, `messages`, `changes`, `notifications` or `files` target. The `messages` target carries Teams events used by the dashboard and desktop notifier. `changes` sends workspace-qualified invalidations; `notifications` carries project notifications; `files` carries repo watcher changes. Read `event.proto` for target-specific filters and topics.

Every event carries its subscription ID. The stream sends a heartbeat first and every 15 seconds while quiet. A single subscription can send `ended` with a Connect code while the others continue. The dashboard shares server change streams through `api/serverChanges.ts`; `sandboxes/remote-change-relay.ts` relays remote changes.

### FileService

`REPO` roots use the native file index (`RepoTreeService`); deletion requires `features.explorerDelete`. `NOTES` uses `notes/notes-file-ops.ts` with mtime revisions; `PROJECT_FILES` uses `workspaces/project-file-ops.ts`; `TASKS` uses `tasks/tasks-file-ops.ts`. Task masks include `name`, `task.status` and `task.archived`. Highlights are code-point ranges (`codePointRange` in coc-api).

`ARTIFACTS` roots name the workspace/project and optional chat owner. `rpc/artifact-files.ts` handles artifacts, canvases, versions, revisions and `RunCanvas`. `SERVER` roots support trusted filesystem reads and folder picking; `PROJECT` roots aggregate member-repo search. Exact access checks, resource IDs and root-specific operations are defined in `file.proto` and the handler.

## REST routes

These are every REST route the server registers (`registerAllRoutes` in `packages/coc/src/server/routes/index.ts`, plus the router built-ins).

| Method | Path | Why it stays REST |
|--------|------|-------------------|
| GET | `/api/health` | Liveness probe for scripts and service managers |
| GET | `/api/admin/export` | Full data export as a file download |
| POST | `/api/admin/import?mode=replace\|merge` | Data import as a file upload. Takes only an `application/json` body, so a cross-site page can't send one without a CORS preflight; the dashboard previews the file itself |
| POST | `/api/workspaces/:id/schedules/:scheduleId/fire` | Fires a schedule with its bearer API token (external callers) |
| GET | `/api/raw?root=&id=[&name=][&download=1][&as=html]&path=` | File bytes a browser loads by URL (`<img>`, `<iframe>`, `<a download>`). The query names the file like FileService: `root=repo` (images and PDFs inline, any file with `download=1`, opted-in HTML with `as=html`), `root=notes` (`name` = notes root; attachments), `root=project-files`, `root=artifact` (`name` = artifact id). Build URLs with `rawFilePath` (coc-shared). Note attachments are uploaded with FileService `CreateFile` (`binary`) on a `NOTES` root |

### Other endpoints

| Path | What |
|------|------|
| `/rpc/*` | Connect RPC (all services above) |
| `/mcp` | MCP server (streamable HTTP) for agents that operate this server |
| `/ws` | Process events WebSocket (dashboard realtime) |
| `/ws/terminal` | Terminal PTY WebSocket |
| `/ws/browser` | Pages of a chat in the server's own browser: frames, input and tab list ([tools](llm-tools.md#server-browser)) |
| `/ws/language-server` | Language server WebSocket |
| `/`, `/index.html`, `/assets/*`, `/icon.svg` | Dashboard SPA and its hashed assets |
