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

Every RPC is `POST /rpc/coc.v1.<Service>/<Method>` (Connect JSON or binary). Server-streaming RPCs use the Connect streaming protocol over the same path. `/rpc` applies the REST CORS policy and answers preflights. The coccontainer proxy maps `/api/agent/:id/rpc/*` to an agent's `/rpc/*`.

### Versioning and feature detection

`Server.api_version` is frozen at 29; do not bump it. Clients detect features by RPC name in `Server.methods` (from `ServerService.GetServer`, computed from the router) and by field presence. New fields take the next free number; a field is never renumbered or reused.

### Resource shape

Resources follow Get/List/Create/Update/Delete. `Update*` takes a `FieldMask`: paths are snake_case on the server and camelCase on the Connect JSON wire. Never put camelCase names in mask paths. Ids are opaque strings; encode and decode them only with the coc-api helpers (`encodeDocumentId`, `encodeAutomationId`, `decodeCommentId`, ...). `buf lint` (STANDARD) requires a unique request and response message per RPC.

### Errors

Errors use Connect codes. A not-found resource is `NOT_FOUND`; bad input is `INVALID_ARGUMENT`; a stale `base_revision` is `ABORTED`; a feature that is off or a state that forbids the call is `FAILED_PRECONDITION`. Handlers that wrap REST-era ops send the old status in the `coc-http-status` response header and an op code in `coc-error-code` (`HTTP_STATUS_HEADER`, `TURN_ACTION_ERROR_CODE_HEADER` in coc-api).

### Live updates

`EventService.Watch` is the one live stream (see [EventService](#eventservice)). `ChatService.WatchChats`/`WatchChat` and `ProjectService.WatchProjects` are deprecated; they are removed once the iOS app reads `EventService.Watch`.

### Tests

The dashboard loads per-area shims from `test/shims/*.ts`; a test's `client.<area>` fake wins, otherwise the shim falls back to a REST-shaped helper in `test/helpers/`. Server suites drive old wire shapes through RPC helpers such as `test/helpers/*-rpc-request.ts`. Connect reads are POSTs, so tests that assert "no writes" must exclude `/rpc/` URLs.

## Services

| Service | Proto | Handler | Covers |
|---------|-------|---------|--------|
| `ServerService` | `server.proto` | `rpc/server-service.ts` | Server info (name, version, commit, identity, `methods`, `dashboard_build`, `chat_count`), token usage and turn performance stats, delegation admission and receipts, voice model (install, transcribe), terminals, container link and container sessions |
| `ProjectService` | `project.proto` | `rpc/project-service.ts` | Projects (repo groups, `group-…` workspaces; pins, order, `usage_limit_auto_retry`, `environment_id`), repos (`ListRepos` with git summaries, `CreateRepo`/`UpdateRepo`/`DeleteRepo`, discovery, access), environments, context items, chat folders, group placements, chat list state (pin order, read-at, unread counts), badge counts, `WatchProjects` (deprecated) |
| `ChatService` | `chat.proto` | `rpc/chat-service.ts` | Chats and messages (see [ChatService](#chatservice)), queue (`GetQueue`/`UpdateQueue`), Ralph sessions, side-notes and Quick Ask, slash commands, prompt completion and recent prompts, chat groups, terminals, attachments, `WatchChats`/`WatchChat` (deprecated) |
| `EventService` | `event.proto` | `coc-api/src/events.ts` | `Watch`: one stream multiplexing subscriptions (see [EventService](#eventservice)) |
| `FileService` | `file.proto` | `rpc/file-service.ts` | Files in a `Root`: `REPO`, `NOTES`, `PROJECT_FILES`, `TASKS` (see [FileService](#fileservice)); roots, previews, resolve, replace text, reveal |
| `GitService` | `git.proto` | `rpc/git-service.ts` | Status, diff, commits, compare, blame, branches, worktrees, revisions, patches, long operations, `Run` (stage, commit, push, pull, rebase, cherry-pick...), notes mirror; repo id may be `sandbox-<id>/<repo>` |
| `PullRequestService` | `pull_request.proto` | `rpc/pull-request-service.ts` | GitHub/ADO pull requests by repo id and number: list, detail, commits, checks and logs, reviewers, review threads and replies, reviews, diff (`full_context`, sides), auto-merge, merge, PR chats, review progress, recent PRs |
| `CommentService` | `comment.proto` | `rpc/comment-service.ts` | Inline comments on files, diffs, notes and tasks (opaque ids via `comment-ids.ts`), counts, resolve, Ask AI |
| `DocumentService` | `document.proto` | `rpc/document-service.ts` | Artifacts, canvases (Kusto, Copilot extension) and notes as documents: versions, revisions, search, run (Kusto), open (extension canvases) |
| `AutomationService` | `automation.proto` | `rpc/automation-service.ts` | Schedules, chat crons and CI triggers as automations (`encodeAutomationId`), runs, dream cards, prompt refinement |
| `WorkItemService` | `work_item.proto` | `rpc/work-item-service.ts` | Work items (`my_work` = My Work Today lists): views, plans, chat bindings, changes, `RunWorkItem` actions; handlers run in process via `rpc/in-process-routes.ts` |
| `ProviderService` | `provider.proto` | `rpc/provider-service.ts` | Agent providers, models, efforts and effort tiers, quota (`ListProviders.quota`), SDK install, one-off `QueryModel` |
| `ExtensionService` | `extension.proto` | `rpc/extension-service.ts` | Plugins and marketplaces, skills and skill folders, MCP servers (see [mcp-settings.md](mcp-settings.md#api-extensionservice)) and MCP sign-in requests, prompts (read-only), LLM tool policy, canvas extensions, language servers |
| `SettingService` | `setting.proto` | `rpc/setting-service.ts` | Setting definitions and values by scope (global, workspace, repo), accounts and sign-ins, repo instructions, integration credentials, browser approved sites |
| `SandboxService` | `sandbox.proto` | `rpc/sandbox-service.ts` | Sandboxes this server hosts (create, get, park, restore, add repo, PRs, delete, capacity) and project sandbox threads (list, create, apply, delete) |
| `RemoteServerService` | `remote_server.proto` | `rpc/remote-server-service.ts` | Remote CoC servers: add, update (mask), connect, reconnect, health, restart, commit transfer |
| `EnvironmentService` | `environment.proto` | `rpc/environment-service.ts` | Saved sandbox host environments |
| `DeviceService` | `device.proto` | `rpc/device-service.ts` | Phone pairing by QR (SSH bootstrap key or Dev Tunnel connect token), device registration, tunnel token renewal |
| `MessagingService` | `messaging.proto` | `rpc/messaging-service.ts` | Teams and WhatsApp: conversations, messages, reactions, connection and sign-in, groups, channel bindings, channels and posts |
| `AdminService` | `admin.proto` | `rpc/admin-service.ts` | Logs (list, watch), restart, data stats, wipe |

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
| GET | `/api/openapi.json`, `/api/docs` | OpenAPI document for the REST routes (`packages/coc/src/server/openapi.yaml`) |
| GET | `/api/admin/export` | Full data export as a file download |
| GET | `/api/admin/import-token` | One-time token for the import upload |
| POST | `/api/admin/import/preview`, `/api/admin/import` | Data import as a file upload |
| GET | `/api/admin/heap` | Heap snapshot download |
| POST | `/api/workspaces/:id/schedules/:scheduleId/fire` | Fires a schedule with its bearer API token (external callers) |
| POST | `/api/processes` | Seeds a process record (imports, tests) |
| PATCH | `/api/processes/:id` | Patches raw process fields (no `customTitle` or `metadata`) |
| GET | `/api/workspaces/:id/files/preview` | File download (`?download=true`) |
| GET | `/api/workspaces/:id/files/html`, `/files/image` | Raw HTML and image bytes for previews |
| GET/POST | `/api/workspaces/:id/notes/image` | Note image bytes; image upload |
| GET | `/api/workspaces/:id/notes/local-image` | Image bytes from a local path a note links to |
| GET | `/api/workspaces/:id/artifacts/:artifactId/raw` | Artifact bytes by URL |
| GET | `/api/repo-groups/:id/files/content` | Project file bytes by URL |
| GET | `/api/fs/browse-helper` | Native folder picker helper |

### Other endpoints

| Path | What |
|------|------|
| `/rpc/*` | Connect RPC (all services above) |
| `/mcp` | MCP server (streamable HTTP) for agents that operate this server |
| `/ws` | Process events WebSocket (dashboard realtime) |
| `/ws/terminal` | Terminal PTY WebSocket |
| `/ws/language-server` | Language server WebSocket |
| `/`, `/index.html`, `/assets/*`, `/icon.svg` | Dashboard SPA and its hashed assets |
