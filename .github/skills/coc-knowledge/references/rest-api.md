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
| Old-shape facades for dashboard callers (`create*Facade`, `*-compat.ts`) | `packages/coc-api/src/` |
| Dashboard wrappers (`api/<area>.ts`) and the HTTP transport for kept REST | `packages/coc-dashboard/src/react/api/`, `.../api/coc-client/` |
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

`EventService.Watch` is the one live stream (see [EventService](#eventservice)). The old per-resource `ChatService.WatchChats`/`WatchChat` and `ProjectService.WatchProjects` RPCs are gone; their handlers (`ChatWatches`/`ProjectWatches` in `coc-api/src/events.ts`) only feed Watch subscriptions.

### Tests

The dashboard loads per-area shims from `test/shims/*.ts`; a test's `client.<area>` fake wins, otherwise the shim falls back to a REST-shaped helper in `test/helpers/`. Server suites drive old wire shapes through RPC helpers such as `test/helpers/*-rpc-request.ts`. Connect reads are POSTs, so tests that assert "no writes" must exclude `/rpc/` URLs.

## Services

| Service | Proto | Handler | Covers |
|---------|-------|---------|--------|
| `ServerService` | `server.proto` (+ `remote_server.proto`, `device.proto`, `admin.proto` messages) | `rpc/server-service.ts` (+ `admin-service.ts`, `remote-server-service.ts`, `device-service.ts` method sets) | Server info (name, version, commit, identity, `methods`, `dashboard_build`, `chat_count`, `data_stats` and `voice` by read mask, `delegation` capabilities), restart, wipe data, log watch, remote CoC servers (CRUD, `validate_only` check, `RunRemoteServer` reconnect/restart, commit transfer), phone pairing and devices, `ListTokenUsage` and `ListTurnPerformance` stats, delegation admission and receipts, voice model (install, delete, transcribe), terminals |
| `ProjectService` | `project.proto` | `rpc/project-service.ts` | Projects (repo groups, `group-…` workspaces; pins, `sort_order`, `usage_limit_auto_retry`, `run_server_id`), repos (`ListRepos` with git summaries, `discover_path`, `access`, `badges`; `CreateRepo`/`UpdateRepo`/`DeleteRepo`), saved environments (`*SavedEnvironment*`), context items, chat folders, group placements, chat list state (pin order, read-at, unread counts) |
| `ChatService` | `chat.proto` | `rpc/chat-service.ts` | Chats and messages (see [ChatService](#chatservice)), queue (`GetQueue`/`UpdateQueue`), Ralph sessions, side-notes and Quick Ask, slash commands, prompt completion and recent prompts, chat groups, terminals, attachments |
| `EventService` | `event.proto` | `coc-api/src/events.ts` | `Watch`: one stream multiplexing subscriptions (see [EventService](#eventservice)) |
| `FileService` | `file.proto` | `rpc/file-service.ts` | Files in a `Root`: `REPO`, `NOTES`, `PROJECT_FILES`, `TASKS` (see [FileService](#fileservice)); roots, previews, resolve, replace text, reveal |
| `GitService` | `git.proto` | `rpc/git-service.ts` | Status, diff, commits, compare, blame, branches, worktrees, revisions, patches, long operations, `Run` (stage, commit, push, pull, rebase, cherry-pick...), notes mirror; repo id may be `sandbox-<id>/<repo>` |
| `PullRequestService` | `pull_request.proto` | `rpc/pull-request-service.ts` | GitHub/ADO pull requests by repo id and number: list, detail, commits, checks and logs, reviewers, review threads and replies, reviews, diff (`full_context`, sides), auto-merge, merge, PR chats, review progress, recent PRs |
| `CommentService` | `comment.proto` | `rpc/comment-service.ts` | Inline comments on files, diffs, notes, tasks and artifacts (opaque ids via `comment-ids.ts`); counts are `ListComments` views (`COUNTS`, `TOTALS`), Ask AI is `CreateComment` of an AI reply (`parent_id` + `ask_ai`), `ResolveComments` is the one action (starts a chat). Stays its own service: comments are not only pull request diff comments |
| `DocumentService` | `document.proto` | `rpc/document-service.ts` | Artifacts, canvases (Kusto, Copilot extension) and notes as documents: versions, revisions, search, run (Kusto), open (extension canvases) |
| `AutomationService` | `automation.proto` | `rpc/automation-service.ts` | Schedules, chat crons and CI triggers as automations (`encodeAutomationId`), runs (`ListAutomationRuns`), dream cards (`ListDreamCards`/`UpdateDreamCard`), prompt refinement (`CreateAutomation` with `validate_only` + `refine_prompt`) |
| `WorkItemService` | `work_item.proto` | `rpc/work-item-service.ts` | Work items (`my_work` = My Work Today lists): views, plans, chat bindings, changes, `RunWorkItem` actions; calls the `work-items/work-item-*-ops.ts` functions |
| `ExtensionService` | `extension.proto` | `rpc/extension-service.ts` | Plugins and marketplaces, skills and skill folders, MCP servers (see [mcp-settings.md](mcp-settings.md#api-extensionservice)) and MCP sign-in requests, prompts (read-only), LLM tool policy, canvas extensions, language servers, agent providers (`provider:<id>`, `rpc/provider-extensions.ts`, messages in `provider.proto`: status, quota with `provider_quota`, models, enabled models, efforts and effort tiers by Update mask, SDK install, one-off `QueryModel`) |
| `SettingService` | `setting.proto` | `rpc/setting-service.ts` | Setting values by scope (server, user, workspace, project) through `GetSettings`/`UpdateSettings`, including typed keys kept outside the config files (`integrations.*`, `browser.approvedSites`, `accounts.rules`, `accounts.bindings.<host>`, `instructions.<mode>`, `tasks.*`; see `setting.proto`); accounts (`List`/`Create`/`Update` (`is_default`)/`DeleteAccount`) and their device-code sign-ins |
| `SandboxService` | `sandbox.proto` | `rpc/sandbox-service.ts` | Sandboxes this server hosts (list, get, create, `UpdateSandbox` state park/restore and repos, delete, capacity, PRs) and project sandbox threads (list, create, apply, delete) |

| `MessagingService` | `messaging.proto` | `rpc/messaging-service.ts` | Teams and WhatsApp: conversations, messages, reactions, connection and sign-in, groups, channel bindings, channels and posts |

### ChatService

Chats are processes: global chats live in `global-workspace-00`, a project's chats in its group workspace (the orchestrator is the project chat, the rest are threads), sandbox chats in `sandbox-<id>`. Messages are conversation turns (`t<turnIndex>`); parts follow the turn timeline with stable ids. A `/compact` result turn is a message holding one `compaction` part; a provider's own compaction is a `compaction` part inside its turn. `Chat.run_location` says where a chat runs, and `Chat.compaction` holds the latest `/compact` run. Never read the summaries index unscoped, and never load a whole history for one page: reads use `getProcessHistory` pages.

### EventService

`Watch` takes 1-32 subscriptions, each with a client id and one target: `chats` (a list filter), `chat` (one chat), `projects`, `messages` (Teams), or `changes`. A `changes` subscription signals only: it sends `synced`, then `Changed{topic, workspace_ids}` for `chats`, `projects`, `sandboxes` or `servers`, at most once a second. Every event carries its subscription id. The stream sends a heartbeat first and every 15 s while quiet. When one subscription stops while the rest go on, it sends `ended` with the Connect code name. The dashboard keeps one `changes` stream per server (`api/serverChanges.ts`); `sandboxes/remote-change-relay.ts` relays remote chat changes.

### FileService

`REPO` roots read through the native file index (`RepoTreeService`); deleting needs `features.explorerDelete`. `NOTES` roots go through `notes/notes-file-ops.ts`; the revision is the note's mtime. `PROJECT_FILES` go through `workspaces/project-file-ops.ts`. `TASKS` go through `tasks/tasks-file-ops.ts` (`File.task`, masks `name`, `task.status`, `task.archived`). Highlights are code-point ranges (`codePointRange` in coc-api).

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
| `/ws/language-server` | Language server WebSocket |
| `/`, `/index.html`, `/assets/*`, `/icon.svg` | Dashboard SPA and its hashed assets |
