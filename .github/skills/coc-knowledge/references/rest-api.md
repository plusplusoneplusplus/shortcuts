# REST API

Single-file endpoint lookup catalog. Route registration: `packages/coc/src/server/routes/index.ts` (work item and Dreams wiring in `routes/work-item-wiring.ts` and `routes/dream-wiring.ts`); typed clients: `packages/coc-client/src/`.

## Conventions

Rows state endpoint-specific behavior. `/api/workspaces/:id` selects a registered workspace; `/api/repos/:repoId` uses the route's repo resolver; `/api/origins/:originId` shares persisted data across same-origin clones. Unscoped settings are server-global. Repo-owned runtime files belong under `~/.coc/repos/<workspaceId>/`. Never edit Work Item storage files directly.

### Provider overrides

Chat launches accept `provider`, `config.model`, `config.reasoningEffort`, `config.effortTier` (`very-low`\|`low`\|`medium`\|`high`), and `autoProviderRouting`. Auto routing resolves omitted providers when enabled; records store the concrete provider. Explicit model/effort overrides the expanded, unpersisted tier. Modes: `ask` or `autopilot`; `plan` aliases Ask. See [sdk-wrapper.md](sdk-wrapper.md).

Chat styles: `default`, `human`, `direct`, `terse`, `structured`; invalid style → `400`. Omitted style uses `features.defaultChatStyle`.

### Origin scoping

Canonical-origin routes distinguish execution from shared files:

- **Clone-dependent PR/provider and execution routes** require query/body `workspaceId` where noted, selecting a concrete same-origin clone; PR routes also accept `repoId`. Unknown or different-origin selections are rejected.
- **Origin-file routes** accept optional clone metadata for validation/migration: recent-opened, roster, cached history/suggestions, progress, bindings, classification polling. Fresh-chat resets require a concrete workspace.

Caches use canonical origin plus item/PR identity and `headSha` where noted; `force=true` refreshes supported reads.

### Chat bindings

Commit/PR/Work Item collections list/create bindings; keyed routes read/remove them (missing removal is a no-op). `POST /:key/fresh` archives the chat and clears its binding; an absent process yields `archivedTaskId: null`.

### Feature gates

Flag-gated domains return unavailable/not-found behavior when the flag is off; specific codes are noted per section.

### Worktree opt-in

Execution routes (`/execute`, `/api/ralph-launch`, `/api/processes/:id/ralph-start`) accept `worktree: { enabled: true, baseRef? }` when `features.gitWorktreeExecution` is on. Omitting it keeps in-place execution; a malformed value returns `400`. See [Git Worktrees](#git-worktrees).

## Connect RPC (`/rpc/*`)

The API is moving to Protobuf services served with Connect RPC; REST areas are deleted as their callers move. Protos live in `packages/coc-api/proto/coc/v1/` and `buf generate` writes TypeScript to `packages/coc-api/src/gen/` (committed; CI checks it is current). The server mounts them with `createRpcHandler` (`packages/coc/src/server/rpc/`) at `POST /rpc/<package>.<Service>/<Method>` (Connect JSON or binary), with the same CORS policy as REST (preflights answered). Clients use `createCocTransport` + `createCocClient` from `@plusplusoneplusplus/coc-api`.

| Service | Methods | Notes |
|---------|---------|-------|
| `coc.v1.ServerService` | `GetServer` | Name (configured server name or short host name), version, install identity, start time, `api_version` |
| `coc.v1.ProjectService` | `ListProjects`, `GetProject`, `CreateProject`, `UpdateProject` (field mask), `DeleteProject`, `WatchProjects` (stream), `ListRepos`, `ListEnvironments`, `ListContextItems`, `CreateContextItems`, `UpdateContextItem` (field mask: `branch`, `read_only`, `note`, `pinned_files`), `DeleteContextItem`, `CloneContextItem`, `ListRemoteRepos` | Projects are repo groups (`group-…` workspaces); repos are member workspaces. Pins are stored in `group.json` (`pinnedAt`) and list first. `usage_limit_auto_retry` maps to `usageLimitAutoRetry` and `environment_id` to `runOn.serverId` (`""` = the group folder, `local` = a sandbox here, else a remote server id from `ListEnvironments`). `ListRepos` lists every repo workspace a project can add. `WatchProjects` re-reads the list every 2 s and sends whole projects, removals and a 15 s heartbeat. Context RPCs (`rpc/project-context-service.ts`) wrap `workspaces/project-context.ts` like the REST context routes and return the whole item list; `ListRemoteRepos` takes a oneof (`github`, `ado`, `ado_orgs`, `ado_projects`) and answers `FAILED_PRECONDITION` when no account is signed in |
| `coc.v1.ProviderService` | `ListProviders` | Turned-on agent providers with availability, models and reasoning efforts (from `/api/agent-providers` logic), plus the default provider |
| `coc.v1.ChatService` | `ListChats`, `SearchChats`, `GetChat`, `CreateChat`, `UpdateChat`, `DeleteChat`, `StopChat`, `ListMessages`, `SendMessage`, `AnswerQuestion`, `WatchChats`, `WatchChat` (streams), `ListCommands`, `CompactChat` | Chats are processes: global chats in `global-workspace-00`, a project's chats in its group workspace (the orchestrator is the project chat, the rest are threads). State follows the Projects look (question = needs you, resolve marks and `adoptedAt` = done). Messages are conversation turns (`t<turnIndex>`), parts follow the timeline with stable ids. Reads use the process store; writes call this server's own REST routes (`/api/queue`, `/api/processes/:id/...`, `/api/repo-groups/:id/threads`). Watches poll every second and diff; streamed text arrives as `PartUpdate`. `states` on `ListChats`/`WatchChats` keeps only those states: the inbox is `all_projects` with needs-you, failed and working. `unread` is not tracked yet. `SearchChats` matches titles, then message text through the store's FTS index (`searchConversations`, `<mark>` snippets turned into plain text + code-point `highlights`, message id `t<turnIndex>`), then previews. `Chat.pull_requests` comes from `rpc/chat-pull-requests.ts`: the `pull_request_chat_bindings` rows for the chat's bare task id, URLs built from the matching workspace remote, state and CI checks read with the server's GitHub/ADO sign-ins in the background (open PRs every 60s, merged/closed once) |
| `coc.v1.DeviceService` | `StartPairing`, `CancelPairing`, `RegisterDevice`, `RenewTunnelAccess`, `ListDevices`, `RemoveDevice` | Phone pairing by QR code (`rpc/device-service.ts`). `StartPairing` opens a 10-minute window and returns `coc-pair:` + base64url(`PairingPayload` JSON) (`encodePairingQr`/`decodePairingQr` in coc-api). SSH: a one-time Ed25519 key goes into `~/.ssh/authorized_keys` as `restrict,port-forwarding,permitopen="127.0.0.1:<port>"` tagged `coc-pairing-<id>`; `RegisterDevice` swaps it for the phone's key (tag `coc-device-<id>`); expired windows are swept every minute and at startup; host key fingerprints come from `/etc/ssh/ssh_host_*_key.pub`. Dev Tunnel: the server mints connect tokens with `devtunnel token <id> --scopes connect` for the tunnel `rpc/hosted-tunnel.ts` finds: the desktop app's `desktop-devtunnel.json`, else `COC_DEVTUNNEL_ID`/`COC_DEVTUNNEL_URL` (set by `coc-serve-loop --tunnel-id`), else a running `devtunnel host <id>` process whose `port list` has this server's port (headless servers); the phone never signs in and renews with its device secret. Devices live in `<dataDir>/devices.json` (secrets hashed). Dashboard: Admin > Server > Phones (`admin/PhonePairingCard.tsx`, plain Connect JSON via `useAdminServer().resolveUrl`) |
| `coc.v1.DocumentService` | `ListDocuments`, `GetDocument`, `UpdateDocument`, `CreateDocument`, `SearchDocuments`, `DeleteDocument` | Artifacts and notes for the phone viewer/editor (`rpc/document-service.ts`), all through this server's own `/artifacts`, `/canvases` and `/notes` routes over loopback so live updates still fire. Scope: a project (its group workspace), a repo, a chat (artifacts with that `processId`), else global. Ids are opaque (base64url of kind, workspace, artifact id or note path). `revision` is the artifact revision or the note mtime; a stale `base_revision` answers ABORTED. Images and Excalidraw are view-only. `SearchDocuments` matches artifact titles plus notes via `/notes/search` (name hits first, line = 0); `DeleteDocument` deletes notes only (no artifact delete route) |
| `coc.v1.ScheduleService` | `ListSchedules`, `UpdateSchedule`, `RunSchedule` | Phone view of schedules (`rpc/schedule-service.ts`) over this server's `/api/workspaces/:ws/schedules` routes (loopback). A project lists its group workspace's and member repos' schedules; no project = every workspace. `UpdateSchedule` sets `status` active/paused; `last_run` is the newest history record. Ids are opaque (base64url of workspace and schedule id). Creating and editing stay in the dashboard |
| `coc.v1.RepoService` | `ListFiles`, `ReadFile`, `FindFiles`, `SearchText`, `GetStatus`, `GetDiff`, `ListCommits`, `GetCommit`, `ListBranches`, `Commit` | Files and Git of one repo workspace (`rpc/repo-service.ts`), all over this server's own `/api/repos/:id/{tree,blob,search,search/content}` and `/api/workspaces/:id/git/...` routes (loopback). Highlights are code-point ranges (`codePointRange`/`codePointRangesOf` in coc-api turn the routes' UTF-16 offsets). An untracked file's diff is built from its text. `ListCommits` pages with an offset token. `Commit` commits the staged changes (all changes when none are staged); push and pull stay in the dashboard |
| `coc.v1.PullRequestService` | `ListPullRequests`, `GetPullRequest`, `ListPullRequestCommits`, `ListPullRequestChecks`, `ListReviewThreads`, `GetPullRequestDiff`, `SetAutoMerge` | One repo's GitHub/ADO pull requests by number (`rpc/pull-request-service.ts`), over this server's `/api/origins/:origin/pull-requests/...` routes (loopback, `workspaceId` = repo id; `originIdResolver` maps the repo id to its origin id like the routes do). One `PullRequest` message (also `Chat.pull_requests`, now in `pull_request.proto`): lists fill summary fields, `GetPullRequest` adds description, reviewers, mergeability, auto-merge, head/base SHAs. Merged/closed filters and title search read the newest 100 and page in the handler. Classification, roster, suggestions and review progress stay in the dashboard |
| `coc.v1.WorkItemService` | `ListWorkItems`, `GetWorkItem`, `CreateWorkItem`, `UpdateWorkItem`, `DeleteWorkItem`, `RunWorkItem` | A repo's work items (`rpc/work-item-service.ts`) over this server's `/api/workspaces/:repo/work-items/...` routes (loopback). Statuses map 1:1 (`readyToExecute` = READY, `executing` = RUNNING), type `work-item` = TASK. `UpdateWorkItem` takes a field mask and writes fields via PATCH, `plan` via PUT `/plan` (new version), `pinned`/`archived` via `/pin` and `/archive`, then re-reads. `runs` come from `executionHistory`, newest first, `chat_id` = process id (task id while queued). `RunWorkItem` posts `/execute` with the composer `ModelChoice`. AI drafting, plan versions, sync/import, submit-PR and review stay in the dashboard |
| `coc.v1.SkillService` | `ListSkills`, `GetSkill`, `DeleteSkill`, `SetSkillEnabled` | Skills (`rpc/skill-service.ts`) over `/api/skills...` (empty `repo_id` = global) and `/api/workspaces/:repo/skills...` (loopback). `enabled` folds the global `globalDisabledSkills` (`/api/skills/config`) and the repo's `disabledSkills` (`/skills-config`); `SetSkillEnabled` rewrites the matching list. Install, scan and extra folders stay in the dashboard |
| `coc.v1.SandboxService` | `ListSandboxes`, `GetSandboxCapacity`, `RestoreSandbox`, `AddSandboxRepo`, `CreateSandboxPullRequests`, `DeleteSandbox` | Sandboxes this server hosts (`rpc/sandbox-service.ts`) over `/api/sandboxes/overview`, `/status`, `/:id/restore`, `/:id/repos`, `/:id/pr`, `DELETE /:id?force=true` (loopback). A `Sandbox` is the overview row (who uses it, chats, PRs); mutations re-read it. Creating a sandbox stays with chats |
| `coc.v1.RemoteServerService` | `ListRemoteServers`, `AddRemoteServer`, `UpdateRemoteServer`, `RemoveRemoteServer`, `TestRemoteServer`, `ConnectRemoteServer`, `DisconnectRemoteServer`, `RestartRemoteServer` | Remote CoC servers (`rpc/remote-server-service.ts`) over `/api/servers...` (loopback). One `address` field is the URL, Dev Tunnel id or SSH host by `kind`; `UpdateRemoteServer` takes a field mask (`label`, `address`, `local_port`). Connect/disconnect re-read the list for the whole record |
| `coc.v1.AdminService` | `ListSettings`, `UpdateSettings`, `ListLogs`, `RestartServer` | Server admin (`rpc/admin-service.ts`). Settings come from `ADMIN_SETTING_DEFINITIONS` (type, runtime, display) plus `GET/PUT /api/admin/config` (value, default, source, revision, restart effects); values are `google.protobuf.Value`, null clears a nullable one. Logs over `/api/logs/history` (fields = the entry's extra JSON). Restart over `POST /api/admin/restart` |
| `coc.v1.PluginService` | `ListPlugins`, `SetPluginEnabled` | Installed agent plugins (`rpc/plugin-service.ts`) over `/api/plugins` and `PUT /api/plugins/:id/enabled` (loopback). `enabled` resolves chat > project > global (default on) for the asked project/chat; each scope's own setting is ON/OFF/UNSPECIFIED (inherit). |

Real handlers live in `packages/coc/src/server/rpc/` and are typed `ServiceImpl<typeof X>`, so every RPC of a service must be implemented. The same protos are served from fixtures by the mock server in `packages/coc-api/src/mock/` for client tests.

## Global Endpoints

| Method | Path | Description |
|--------|------|-------------|
| GET | `/api/health` | Health, uptime, process count, and native file/Notes index availability |
| GET | `/api/config` | Server configuration |
| GET | `/api/config/runtime` | Runtime feature/provider flags and config revision; remote worktree capability via `gitWorktreeExecutionEnabled` |
| GET/PUT | `/api/preferences` | Read/update global UI preferences |
| GET | `/api/logs` | Server log ring buffer |
| GET | `/api/stats` | Token usage + cost stats |
| GET | `/api/agent-providers` | Copilot/Codex/Claude enabled + SDK availability. Codex auth is owned by the Codex SDK/CLI |
| GET | `/api/agent-providers/quota` | Cached provider quota snapshots where supported; `?force=1` refreshes live and updates the cache |
| GET | `/api/accounts` | Connected GitHub/Azure DevOps accounts (no tokens), owner/org rules, repo/project bindings, `githubSignIn` |
| POST | `/api/accounts/github/sign-in`, `/api/accounts/ado/sign-in` | Start a device-code sign-in (GitHub OAuth device flow / `az login --use-device-code`); poll `GET /api/accounts/sign-in/:id`, cancel with DELETE |
| POST | `/api/accounts/github/token`, `/api/accounts/ado` | Add a GitHub token (checked with `GET /user`) / connect an Azure CLI account (`GET /api/accounts/ado/cli-accounts` lists them) |
| POST | `/api/accounts/github/import-gh-cli` | Copy every GitHub CLI sign-in (gh `hosts.yml` accounts, tokens via the native auth SDK, checked with `GET /user`) as `gh-cli` accounts → `{imported, failed[{host, login, error}]}`; CoC never runs `gh` afterwards |
| PUT | `/api/accounts/rules`, `/api/accounts/bindings` | Owner/org rules (`host` or `host/owner` -> login); per-repo/project account per host |
| POST/DELETE | `/api/accounts/:id/default`, `/api/accounts/:id` | Make host default / remove account and its token. `POST /api/accounts/verify` re-checks GitHub tokens |
| GET | `/api/plugins`, `/api/plugins/catalog?marketplace=` | Installed plugins, marketplaces, enablement overrides, auto-update setting / catalog entries with `installed` and `supported`. All `/api/plugins` routes 404 while `plugins.enabled` is off |
| POST/DELETE | `/api/plugins/marketplaces`, `/api/plugins/marketplaces/:name[?force=1]` | Add a marketplace (`{ source }`: `owner/repo#ref`, GitHub URL, local folder) / remove it; `POST .../:name/refresh`, `PUT .../:name/auto-update` |
| POST/DELETE | `/api/plugins/install`, `/api/plugins/:id[?deleteData=1]` | Install (`{ spec }`: `plugin@marketplace`, `owner/repo[:path][#ref]`, folder) / remove. `POST /api/plugins/:id/update`, `POST /api/plugins/check-updates { apply? }`, `PUT /api/plugins/settings { autoUpdate }` |
| PUT | `/api/plugins/:id/enabled` | `{ scope: global\|project\|chat, key?, enabled: true\|false\|null }` (null = inherit) |

## Agent Providers

| Method | Path | Description |
|--------|------|-------------|
| GET | `/api/agent-providers/:provider/models` | Provider model catalog |
| GET/PUT | `/api/agent-providers/:provider/models/enabled` | Read/set enabled models |
| GET/PUT | `/api/agent-providers/:provider/models/reasoning-efforts` | Read/set per-model reasoning effort overrides |
| POST | `/api/agent-providers/:provider/models/query` | Test prompt against a provider model |

## Workspace Management

| Method | Path | Description |
|--------|------|-------------|
| GET/POST | `/api/workspaces` | List / register workspaces |
| GET | `/api/workspaces/active` | Recent active-workspace reports by dashboard client |
| POST | `/api/workspaces/active` | Report selected workspace by `clientId`; `workspaceId: null` clears it |
| DELETE | `/api/workspaces/:id` | Unregister workspace |
| PATCH | `/api/workspaces/:id` | Update metadata; workspace mutations broadcast `workspace-topology-changed` |
| GET | `/api/workspaces/:id/git-info` | Cached branch, dirty state, detached flag, upstream name (null when none) with its ahead/behind, and remote metadata; `refresh=true` reads fresh local status, bypasses backoff and returns 503 on failure |
| POST | `/api/git-info/batch` | Batched metadata for physical workspaces; body `refresh: true` bypasses freshness/backoff, returning explicit null for failed members alongside successful results |
| GET/PATCH | `/api/workspaces/:id/preferences` | Read/update per-repo preferences |
| GET | `/api/workspaces/:id/instructions` | List custom instruction files for modes `base`, `ask`, `autopilot` |
| GET/PUT/DELETE | `/api/workspaces/:id/instructions/:mode` | Read/update/delete one instruction file (`base`\|`ask`\|`autopilot`; `plan` is an Ask alias) |
| GET/PUT/PATCH | `/api/workspaces/:id/language-servers` | Read/replace/merge `definitions`, `searchPaths` and sanitized runtime status. PUT defaults omitted fields; PATCH preserves them; invalid definitions or paths → `400`, no write |
| POST | `/api/workspaces/:id/language-servers/retry` | Rediscover/retry opaque `sessionId`; unknown or cross-workspace session → `404`. See [language-servers.md](language-servers.md) |
| GET/PUT | `/api/workspaces/:id/llm-tools-config` | Disabled tools + `conversationRetrievalAvailable`; unknown tool names filtered |
| GET | `/api/workspaces/:id/summary` | Workspace task hierarchy (`{ tasks }`) |
| GET | `/api/workspaces/:id/endev/status` | Cached EnDev xDPU eligibility; `?refresh=true` revalidates |
| POST | `/api/workspaces/:id/endev/revalidate` | Force EnDev xDPU revalidation |
| POST | `/api/repo-groups` | Create virtual group; members must be registered non-virtual repos, description/read-only keys must be members |
| GET | `/api/repo-groups/:id` | Resolved membership and description/read-only metadata; missing members marked stale; `orchestratorProcessId` once the project has an orchestrator (the first `POST /api/queue` chat with `context.orchestrator: true` in the group, run as `sentinel`; kept unless that chat is gone; the flag is dropped outside repo groups); `adoptedAt` and `threadMarks` (Projects look thread stages) when set |
| POST | `/api/repo-groups/:id/threads` | Projects look thread bookkeeping: `{adopt: true}` stamps `adoptedAt` once (also stamped when an orchestrator is claimed); `{threadId, resolved}` records `threadMarks[threadId] = {resolved, at: now}`. Returns `{adoptedAt?, threadMarks?}`; `400` bad mark, `404` unknown project. View state only (sandbox threads; chats keep their own mark via `PATCH /api/processes/:id/resolve`) |
| GET | `/api/repo-groups/:id/search` | Search live member indexes by `q`; ranked cross-repo results and completeness status, `limit` 1–200 |
| GET | `/api/repo-groups/:id/chats` | Read-only owning-server group/member feed with `ownerWorkspaceId` rows; non-search returns first-page active rows/pins and activity-ordered history; body FTS `q` paginates one global activity-ordered sequence across all statuses with owner/canonical ties and plain `snippets`; `limit` 1–200, `owners`, `statuses`, `archived`, `type`; cursor binds membership, filters and activity snapshot (409 `STALE_CURSOR` on changes); exact counts/unread, partial for unavailable sources |
| POST | `/api/repo-groups/:id/git/pull-all` | Unattended `pull --rebase` (current branch) of every live member, 3 at a time, via the shared `safe-pull` rules (skip in-flight/dirty/mid-operation, abort conflicted rebase; same job record/broadcast as manual Pull); waits, then returns `results[]` in member order with `outcome` (auto-pull outcomes + `skipped-stale`), `message`, `updated` |
| PATCH | `/api/repo-groups/:id` | Rename/replace members (same save path as the orchestrator's `add_project_repo` tool); partially patch descriptions/read-only flags, pruning removed members; `runOn: {serverId} \| null` sets or clears where new project chats run (`serverId` = a remote server id, or `local` for sandboxes on this server; GET/PATCH echo `runOn` when set; `POST /api/repo-groups` accepts it too); `sandboxSetup: {<memberId>: {command?, copy?[]} \| null}` patches per member how its fresh sandboxes are prepared (`null` or empty clears; echoed when set). Project settings (GET/PATCH echo them when set; `null` clears): `instructions` (≤16,000 chars, added to every project chat's `repo_group_context` block, including sandbox threads), `models: {orchestrator?, threads?}` (each a composer AI selection `{provider, model?, reasoningEffort?, effortTier?, autoProviderRouting?}`, patched per role; the dashboard preselects them, and orchestrator-started or sandbox threads that name no model use `threads`), `usageLimitAutoRetry` (per-project override of `chat.usageLimitAutoRetry`, also for its local sandbox chats) |
| DELETE | `/api/repo-groups/:id` | Deregister group, retain its data |
| GET | `/api/repo-groups/:id/context` | Project context as one typed list `{items[{id, kind: folder\|github\|ado\|git, name, url?, webUrl?, branch?, workspaceId?, rootPath?, readOnly, note?, checkout: own\|managed\|none\|cloning\|failed, checkoutError?, missing?, machine?}]}`: members first (a member with no GitHub/ADO/git remote is a `folder` on this computer), then repos added by URL with no checkout here (`id` = `repo:<host/path key>`). `workspaces/project-context.ts` |
| POST | `/api/repo-groups/:id/context` | `{repos:[{url, branch?, readOnly?, note?}]}` (≤50) adds repos by URL into group.json `remoteRepos`; one already in the project (any URL form) is skipped; one whose clone is registered here is linked to it at once (joins `members`, read-only/note move to the member maps). Returns `{items}`. A chat in the project folder (no `runOn`) first clones unlinked repos into `<dataDir>/clones/<host>/<path>` with the connected account, registers and links them; failures are named in `repo_group_context`. Sandboxes check unlinked repos out by URL (`branch` → `baseRef`) |
| PATCH/DELETE | `/api/repo-groups/:id/context/:itemId` | `{branch?, readOnly?, note?}` (`null`/empty clears) or remove (a linked repo leaves `members` too; clones stay on disk) → `{items}`; `404` unknown item |
| POST | `/api/repo-groups/:id/context/:itemId/pin` | `{path, pinned}` pin or unpin a file from a repo or folder (path relative to its checkout; must exist when checked out here) → `{items}` with `pinnedFiles`; stored in group.json `repoPins` by repo identity key (or `ws:<id>` for folders), so pins survive linking; max 50; chats get absolute paths, sandbox threads get `<repo>: <path>` in their instructions |
| POST | `/api/repo-groups/:id/context/:itemId/clone` | Start cloning an unlinked repo → `202 {items}`; the end is broadcast as `workspace-topology-changed` |
| GET | `/api/context-repos/github` | `?host=&login=&q=` repos the account (default: the host default) reaches, most recently pushed first, `q` filters `owner/repo`, an exact `owner/repo` is also looked up → `{repos[{name, url, webUrl?, defaultBranch?, private?, updatedAt?}]}`; `409` no account |
| GET | `/api/context-repos/ado/{orgs,projects,repos}` | `?login=` (default: resolver), `org`, `project`, `q`: Azure DevOps REST with the account's Azure CLI token → `{organizations}`, `{projects}`, `{repos}` (disabled repos left out, clone URL without `org@`) |
| GET | `/api/repo-groups/:id/files` | Project files (`<groupRoot>/files/`; every project chat's `repo_group_context` names the folder and the pinned paths, local sandbox threads get it as an extra directory, remote sandboxes do not): `?path=` folder → `{root, path, entries[{path, name, type, size?, modifiedAt}], pinnedFiles, storage{usedBytes, freeBytes?}}`, folders first; a missing folder lists empty. Paths are relative; `..`, absolute paths and symlink escapes → `400` |
| GET | `/api/repo-groups/:id/files/content` | `?path=` file bytes (`nosniff`, `no-store`, artifact CSP); `download=1` adds `Content-Disposition: attachment`; `404` missing |
| PUT | `/api/repo-groups/:id/files/content` | `{path, contentBase64}` (≤50 MB) writes a file, creating folders → `{entry}` |
| POST | `/api/repo-groups/:id/files/folder` | `{path}` creates a folder |
| POST | `/api/repo-groups/:id/files/move` | `{from, to}` rename/move without overwrite; pins under `from` follow → `{entry, pinnedFiles}` |
| POST | `/api/repo-groups/:id/files/pin` | `{path, pinned}` → `{pinnedFiles}` (group.json `pinnedFiles`, ≤50; pinning needs an existing file). Pinned paths are named in every chat's `repo_group_context` |
| DELETE | `/api/repo-groups/:id/files` | `?path=` deletes a file or folder and its pins → `{removed, pinnedFiles}` |

## Canvases and artifacts

Artifact and canvas-read tools use the Admin "Artifacts" setting, stored as `canvas.enabled` (default on); installed Copilot extension operations use the independent default-off `canvasExtensions.enabled` gate. Mutations emit `canvas-updated` on WebSocket and owning-process SSE. See [spa/canvas.md](spa/canvas.md).

Artifacts are the file-like records (`markdown`, `code`, `excalidraw`, `html`, `image`), stored under `repos/<ws>/artifacts/<id>/`; Kusto and `copilot-extension` records stay Canvas records under `repos/<ws>/canvases/<id>/`. `CanvasStore` resolves an id in either root and moves a static record it still finds under `canvases/` into `artifacts/` on first read or listing, keeping id, versions and comments. The `/canvases` record routes below serve every record as `{ canvas }`. Comments on any record use the shared comment route (`kind=artifact`, see [Comments](#comments)). The same detail, save and versions routes also exist under `/api/workspaces/:id/artifacts/:artifactId`, answer `{ artifact }` with a `kind` (`markdown`, `code`, `svg` for code with language `svg`, `excalidraw`, `html`, `image`) instead of `type`, and return `404 Artifact not found` for Canvas records. Image records hold base64 `content` plus `mimeType` (PNG, JPEG, GIF, WebP), keep 10 versions instead of the usual cap, and only their title can change over PUT. `GET /api/workspaces/:id/artifacts/:artifactId/raw` serves the bytes with the record's content type, `nosniff` and `no-store` (`?download=1` adds an attachment filename); HTML and SVG get a `Content-Security-Policy` with `sandbox allow-scripts` and `default-src 'none'`, so the page runs in an opaque origin with no network. `GET /api/workspaces/:id/artifacts` lists artifact descriptors only (`?processId=` filter). The typed client is `client.artifacts`.

| Method | Path | Description |
|--------|------|-------------|
| GET | `/api/workspaces/:id/canvases` | Canvas and artifact descriptors, newest first; `?processId=` filters to one chat process |
| GET | `/api/workspaces/:id/canvases/:canvasId` | Full record (descriptor + content) |
| PUT | `/api/workspaces/:id/canvases/:canvasId` | Save content/edits/title with optional `expectedRevision`; stale revision → `409 revision-conflict` with current canvas/revision |
| GET | `/api/workspaces/:id/canvases/:canvasId/versions` | Snapshot metadata (revision, editor, updatedAt) newest first; written per persisted revision, capped at 50. Read from each snapshot's head (content is the last key), so listing cost does not grow with content size |
| GET | `/api/workspaces/:id/canvases/:canvasId/versions/:rev` | One full snapshot (metadata + content) |
| POST | `/api/workspaces/:id/canvases/:canvasId/copilot-extension/open` | Reopen a saved `copilot-extension` with its stored conversation/identity/input; returns ephemeral URL and extension key (`no-store`). Disabled/unavailable runtime or missing/wrong-kind record → `404`; invalid ID → `400`; invalid/unavailable owner, record or runtime failure → `422` with structured CanvasError details |
| POST | `/api/workspaces/:id/canvases/:canvasId/copilot-extension/reload` | Force retirement of the saved record's workspace/conversation/extension runtime, then reopen all its saved open instances/input; bypass hashes for imported code. Reload markers and passive updates refresh visible guests or show runtime errors. Same validation/errors as open; disconnected requests cannot persist late results |

## Filesystem

| Method | Path | Description |
|--------|------|-------------|
| GET | `/api/fs/browse` | Browse local directories for repo path selection |
| GET | `/api/fs/browse-helper` | Same-origin helper page for container-mode directory browsing |
| GET | `/api/fs/blob?path=<absolute>` | Read one file under CoC trusted data dirs (`~/.copilot`, server data dir, OS temp) or any registered workspace/repo root; arbitrary paths rejected |
| GET | `/api/workspaces/:id/files/preview?path=<path>` | Bounded preview from workspace/member roots, task roots, server data, `~/.copilot`, or OS temp (including macOS `/tmp` and `/private/tmp`); groups return `resolvedWorkspaceId`. `resolve=true` returns metadata; `download=true` streams regular-file bytes with attachment headers. Every mode validates realpath containment; writes remain workspace-scoped |
| GET | `/api/workspaces/:id/files/html?path=<path>` | Serve a sandboxed HTML preview from the workspace, its repo output data, OS temp (including macOS `/tmp` and `/private/tmp`), `~/.copilot`, `~/.codex`, or `~/.claude`; canonical-path checks reject symlink escapes |
| GET | `/api/workspaces/:id/files/html/resolve?path=<path>` | Validate the same HTML allowlist and return `{ path }` with the canonical absolute path for a local desktop HTML tab |

## Repository browsing

| Method | Path | Description |
|--------|------|-------------|
| GET | `/api/repos/:repoId/file-identity?path=<relative>` | Owning-filesystem spelling as `{path}` for a contained regular file; case aliases require filesystem proof. Unknown repo → `404`; invalid, unavailable or ambiguous identity → `400` |
| GET | `/api/repos/:repoId/search/content` | Bounded content search with text/regex/glob filters. `fileScope=tracked` includes ignored tracked files; `includeUntracked` adds non-ignored files. Non-Git tracked search → `409 TRACKED_CONTENT_SEARCH_UNAVAILABLE` |
| DELETE | `/api/repos/:repoId/entry?path=<relative>` | Permanent guarded deletion on the owning server, physical workspaces only; live `features.explorerDelete` defaults on; explicit `false` returns `404 EXPLORER_DELETE_DISABLED`. Success `{success:true}`; errors `{error,code,partial,removedEntries}`: invalid/protected → `400`, missing → `404`, changed → `409`, permission/offline/I/O → `500`. Links are unlinked, partial mutations refresh indexes, no rollback; race revalidation is best effort |

## Git

| Method | Path | Description |
|--------|------|-------------|
| POST | `/api/git/clone` | Clone a git URL into a parent directory with the server process's credentials; returns `clonedPath`, or `{ error }` on failure |
| GET | `/api/workspaces/:id/git/file-history?path=&limit=&skip=` | `{commits,hasMore}` for one file on HEAD, newest first, `--follow` renames; each commit carries the file's `path` there plus `oldPath` for a rename. Pages re-read from HEAD (`skip` ≤ 10 000). No commits/untracked → empty; outside path → `400`. The per-file `/diff` accepts `oldPath` to pair a rename |
| GET | `/api/workspaces/:id/git/file-blame?path=` | `{lines,commits}` from `git blame --porcelain HEAD`: per HEAD line `{hash,text}`, and per commit subject/author/date plus the file's `path` there (whole-file renames followed). No commits/not in HEAD → empty; outside path → `400` |
| GET | `/api/workspaces/:id/git/commits/:hash/files/*/diff-content` | First-parent/commit text snapshots (empty base for root); rename-aware, binary/submodule/symlink/10 MB guards. Missing → `404`; invalid hash → `400` |
| GET | `/api/workspaces/:id/git/branch-range/files/*/diff-content` | Merge-base/HEAD snapshots, `base=default-branch\|upstream`; same content guards. `modifiedMatchesWorkingCopy` rechecks clean HEAD and exact disk bytes, including cache hits |
| POST | `/api/workspaces/:id/git/changes/revert` | Revert one status row `{filePath,stage,expected}`; `expected` is every row (`filePath`,`stage`, status letter, `originalPath`) the client showed for the affected paths. Paths outside the workspace or malformed body → `400`. Forge `revertChange` re-reads status and returns `{success:false,error}` when rows differ, on conflicts, directories or an untracked file a restore would overwrite; otherwise unstaged → `git restore --worktree`, staged/intent-to-add → `git restore --source=HEAD --staged --worktree` (renames include the original), untracked → unlink. Broadcasts `git-changed` |
| POST | `/api/workspaces/:id/git/fetch` | Fetch all or selected remote; `currentBranchOnly` fetches one validated upstream ref without tags, rejecting detached/missing/ambiguous upstream before network access |
| POST | `/api/workspaces/:id/git/pull` | Async pull, optional rebase; `currentBranchOnly` uses fetch's exact-upstream rules |
| POST | `/api/workspaces/:id/git/cherry-pick` | Pick `hash` or ordered `hashes` onto optional local `targetBranch`; cross-branch dirty tree → `409` |
| POST | `/api/workspaces/:id/git/patch/export` | Export `hash`/oldest-first `hashes` as one format-patch mailbox; sanitized source metadata, no root paths/credentials |
| POST | `/api/workspaces/:id/git/patch/apply` | One `git am --3way`; dirty → `409` unless `stashAndContinue`, conflict → `409` with `appliedCount`, leaving am paused |
| POST | `/api/workspaces/:id/git/rebase-reorder` | Enqueue Autopilot reorder of oldest-first commits; `202` task/job IDs, `409` unavailable/busy |
| GET | `/api/workspaces/:id/git/ops/latest` | Most recent git-op job, optional `?op=` filter; `null` when none |
| GET | `/api/workspaces/:id/git/ops/:jobId` | One git-op job scoped to the workspace; `404` when unknown |
| GET/POST | `/api/workspaces/:id/commit-chat-bindings` | List/create commit hash → chat task bindings (see [Chat bindings](#chat-bindings)) |
| GET/DELETE | `/api/workspaces/:id/commit-chat-bindings/:commitHash` | Read/remove one binding |
| POST | `/api/workspaces/:id/commit-chat-bindings/rebind` | Move `oldHash` → `newHash` and update process metadata; failed process update rolls binding back |
| POST | `/api/workspaces/:id/commit-chat-bindings/:commitHash/fresh` | Archive + clear the bound commit chat |


## Repo Sandboxes

A server hosts sandboxes for other CoC servers' projects when `sandboxes.hostEnabled` is on (Admin → Sandboxes, default off). A sandbox is one worktree per requested repo URL under `<location>/<id>/<repo>/` (`sandboxes.location`, default `<dataDir>/sandboxes`), all on branch `coc/<slug>-<8hex>` (read-only repos detached), made from a shared bare clone per URL at `<location>/repos/<host>/<path>.git` cloned with this server's own Git sign-ins (Azure DevOps over https gets an `Authorization: Bearer` header from the Azure CLI token, passed to that clone/fetch only through `GIT_CONFIG_*` environment variables; other hosts use the machine's Git credentials; nothing comes from the requesting server). Only `https://`, `http://`, `ssh://` and scp-style URLs are accepted; local paths, `file://` and `ext::` are refused. The folder is registered as hidden virtual workspace `sandbox-<id>`; chats are queued into it with the normal `POST /api/queue`. Records: SQLite `documents` collection `sandboxes`. Code: the `@plusplusoneplusplus/coc-sandboxes` package (`SandboxManager`: URL parsing, clone cache, worktrees, quotas, disk checks, idle sweep; no chat knowledge) and CoC's host layer `src/server/sandboxes/` (`SandboxService`: hidden workspace, chat lists, hosting switch, PRs, Apply to my folders, routes).

| Method | Path | Description |
|---|---|---|
| GET | `/api/sandboxes/capabilities` | `{enabled, maxSandboxes, activeSandboxes, maxPerRepo, location, freeBytes?, minFreeBytes}`; `freeBytes` is measured live on the disk holding `location` (absent when unreadable); answers even when off |
| GET | `/api/sandboxes/status` | `SandboxManagerStatus`: `state` (`ok`/`full`/`low-disk`/`hosting-off`), `capacity {max, active, preparing, parked}`, `perRepo {default, usage[{repo, active, limit}]}`, `disk {location, freeBytes?, minFreeBytes, cacheBytes}`, `cachedRepos[{repo, lastFetchAt?}]`, `auth[{host, ok, how}]` for github.com, dev.azure.com and every cached host (`az` = Azure CLI token, `gh` = GitHub CLI signed in, `git` = the machine's Git credentials, unchecked); for picking a server |
| POST | `/api/sandboxes` | `{repos:[{url, baseRef?, readOnly?, setupCommand?}], title?, origin?:{server, project?}}` → `202 {sandbox}` with status `preparing`; clone/fetch/worktrees (then each repo's `setupCommand` through the shell in its worktree, 30 min cap) run in the background to `ready` or `failed` (`error`). `400` bad URL/ref, `403` off, `429` at `maxSandboxes` or at the repo's limit (`sandboxes.maxPerRepo`, default 5, overridden per repo by `sandboxes.repoLimits` lines `host/owner/repo = N`). While preparing, the checkout size is summed from `git ls-tree -l`; the sandbox fails with "Not enough disk space" when free space minus space held by other sandboxes being prepared minus that size would drop below `sandboxes.minFreeGb` (default 5). Ready sandboxes record `sizeBytes` |
| GET | `/api/sandboxes?origin=<server>[:<project>]` | Sandboxes not removed, newest first, each with its `chats` |
| GET | `/api/sandboxes/:id` | One sandbox with `chats` (`processId`, `title`, `status`) |
| POST | `/api/sandboxes/:id/pr` | `{title?, body?, draft?}` → `{sandbox, results[]}`: per writable repo, push the sandbox branch and open a PR against its `baseRef` or default branch via `createPullRequest` with this server's connected account (provider REST API) (`created`/`existing` with `url`, stored as `repos[].pullRequest` `{url, id, state, stateAt}`; the `sandboxes:pr-state` background job re-reads open/draft PRs every 60s with this server's sign-ins and records `merged`/`closed`), or report `no-changes`, `uncommitted`, `failed` (`error`). `409` unless `ready` |
| POST | `/api/sandboxes/:id/restore` | A `parked` sandbox gets its worktrees back from the kept branches and is `ready` again; needs a free slot (`429` otherwise), `409` when not parked |
| DELETE | `/api/sandboxes/:id?force=true` | Removes worktrees, branch, folder and workspace for good (a parked sandbox: its branches); `409` while preparing, while a chat runs, or (without `force`) with uncommitted changes |

`POST /api/sandboxes` takes an optional `requestId`: a repeat within 24 hours returns the first sandbox. An optional `firstChat` (`{ content, mode?, provider?, model?, reasoningEffort?, effortTier?, attachments? }`) makes it a sandbox thread: `SandboxService` stores it (collection `sandbox-first-chats`), queues it once the sandbox is `ready` (also after a restart, from `recover()`), and reports `firstChat { state: pending|started|failed, processId?, error? }` on the sandbox; a retried request keeps the first one. At most 2 sandboxes prepare at once (the rest stay `preparing`), and every Git write to one shared clone runs alone. The hourly job `sandboxes:idle-sweep` releases a sandbox with no chat activity for `sandboxes.idleDays` days (default 7, 0 = never), or whose chats are all resolved (`threadResolution`), skipping any with a running chat. A sandbox holding work (uncommitted changes, or commits in no pull request) is `parked`: uncommitted changes become a `coc: snapshot before cleanup` commit, the folder and workspace go, and the branch stays in the clone cache; parked sandboxes take no slot and are removed for good after 30 days. Other sandboxes are removed. Shared clones no sandbox has used for 30 days leave the cache. At startup, sandboxes the previous run left `preparing` fail and stale worktrees are pruned. With hosting off the job handles only local sandboxes.

A local project (repo group) with a `runOn` starts each chat in its own sandbox: on the registered remote server it names, or on this server when `runOn.serverId` is `local` (`LOCAL_SANDBOX_SERVER_ID`). Every member must have a `remoteUrl`. The server asks the host for a sandbox (`origin` = this server's identity, the group id and the project `instructions`, which chats in that sandbox get in their context block; locally `SandboxService.create(..., {local: true})` in-process, recorded `local: true`, which needs no `hostEnabled` and may also be PR'd, removed and swept with hosting off), keeps a link (SQLite `documents` collection `remote-project-chats`, keyed by group), and once the sandbox is `ready` queues the first message in its workspace: locally through the normal queue; on a remote added by URL through the guarded remote-chat admission (`startRemoteChat`). A remote reached through a tunnel (`devtunnel`, `ssh`) instead gets one `send_message` call on its `/mcp` (link id as `requestId`, retried once) that creates the sandbox with `firstChat`; the link (`firstChatOnHost`) then waits for the sandbox's `firstChat` to report `started` or `failed`. Each sandbox workspace has its own queue, so a project's chats run side by side. A member's `sandboxSetup.command` goes with the request as that repo's `setupCommand` (any host); its `copy` patterns apply only locally: matching entries of `git ls-files --others --ignored --exclude-standard --directory` in the member folder are copied into the worktree (never over existing files; a pattern without `/` matches the last segment). Both run while the sandbox is `preparing`; the repo records `copied[]` and `setup {command, ok, output}`, a failed setup still leaves the sandbox `ready`, and the chat list reports it as `setupFailures[]`. The background job `remote-project-chats:advance` polls preparing links every 3 s and gives up after 1 h. Link `state`: `preparing`, `started` (`processId`), `failed` (`error`), `uncertain` (the remote did not confirm admission).

| Method | Path | Description |
|---|---|---|
| GET | `/api/repo-groups/:id/remote-chats` | Links newest first (local and remote; `serverLabel` "This computer" for local), merged with the host's live sandbox list: `online`, `baseUrl` (a remote's URL, while online; absent for local), `branch`, `sandboxStatus`, `chatStatus`, `pullRequests` (`{name, url, state?}` per repo); an offline remote returns the last known link with `online: false` |
| POST | `/api/repo-groups/:id/remote-chats` | `{content, mode?, provider?, model?, title?}` → `202 {chat}` in `preparing`. Members with no remote URL (folders) are left out and named in the sandbox's project instructions; another server's thread gets the project's pinned files (with uploads the message names, at most 10) as first-message attachments. `400` empty content, no `runOn`, or no member with a URL; `409` unknown or offline server; a local sandbox's own limit errors keep their status (`429`) |
| POST | `/api/repo-groups/:id/remote-chats/:chatId/apply` | Local sandboxes only: `{mode?: 'squash'\|'merge'}` (default squash, commit message = sandbox title) → `{results[]}` per writable repo: fetch the sandbox branch into the member folder with the same repo URL and merge it into that folder's current branch. `applied` (`commit`), `no-changes`, `uncommitted` (sandbox), `no-folder`, `folder-dirty` (untouched), `conflict` (undone with `reset --merge`, folder as it was), `failed`. `400` remote link, `404` unknown chat or removed sandbox, `409` not ready or a chat still running |
| DELETE | `/api/repo-groups/:id/remote-chats/:chatId` | Forget the link; the remote sandbox is left as is |
## Git Worktrees

Disabled-by-default `features.gitWorktreeExecution`. The target server creates isolated per-run worktrees from committed objects under workspace data: no network Git operations or source-branch switch; dirty source changes are excluded with a warning. See [ralph-launch.md](ralph-launch.md) and [spa/git-and-prs.md](spa/git-and-prs.md).

| Method | Path | Description |
|--------|------|-------------|
| GET | `/api/workspaces/:workspaceId/worktrees` | Newest-first run worktree records (SQLite `documents` collection `git-worktrees`); empty when flag off or data dir unavailable |
| POST | `/api/workspaces/:workspaceId/worktrees/:id/cleanup` | Idempotent non-force removal; retain branch. Flag off → `400`, unknown → `404`, active run/dirty Git refusal → `409`, record retained |

## Processes

| Method | Path | Description |
|--------|------|-------------|
| GET | `/api/processes` | List processes (search/filter). `archived=false\|true` keeps only unarchived / archived rows; absent returns both |
| GET | `/api/processes/summaries` | Lightweight index rows, no transcripts: `{ summaries, total, limit, offset }` (default limit 100). Same filters as `/api/processes`; the Projects shell polls `workspace=<project>&archived=false&limit=200`, which reads `idx_processes_ws_unarchived_activity` and never visits archived rows |
| GET | `/api/processes/:id` | Owner-scoped detail (`workspace`); queued `queue_<taskId>` returns launch metadata. `preview=true` requires `workspace` and returns only job identity/state and an 800-character recorded assistant/result/error excerpt with freshness, excluding prompts/transcripts/children and taking precedence over paging. Otherwise, explicit `turnsLimit` returns the latest paired turn page plus `history` metadata; without it the full detail is returned. Header-only reads (existence probes, status/metadata checks) pass `exclude=conversation`, which drops turns, prompts and results from the response; long chats can be tens of MB |
| GET | `/api/processes/:id/turns` | Owning `workspace`, exclusive nonnegative `beforeTurnIndex`, `limit` 1–200 (default 30); bounded chronological `{ turns, oldestTurnIndex, hasMore, totalTurns, historyRevision }`, invalid parameters → `400`, missing/foreign process → `404` |
| GET | `/api/processes/:id/tool-inventory` | Required owning `workspace`; latest-started-turn `{ state: unavailable \| pending \| captured, turn?, snapshot? }` with descriptor-only tools, provider/time and explicit category completeness/truncation; bounded native read, no transcript hydration or runtime probes; missing/foreign process → `404`, storage failure → `500`. Cancellable client: `processes.getToolInventory` |
| PATCH | `/api/processes/:id` | Partial update. `metadata` replaces the stored object; `metadataPatch: { set?: object, unset?: string[] }` merges into current metadata. The two are mutually exclusive |
| DELETE | `/api/processes/:id` | Delete process |
| POST | `/api/processes/:id/message` | Follow-up with delivery/AI/style overrides. `deliveryMode: 'immediate'` steers a running turn whatever the style (the style applies on the next real turn); response `delivery: 'steered' \| 'queued'` reports whether the live turn accepted it or it was buffered/enqueued (also `delivered` on the `message-queued` SSE event). Provider switch requires idle (`409 PROVIDER_SWITCH_REQUIRES_IDLE`); cancelled chats require strict resumable SDK binding (`409 SESSION_NOT_RESUMABLE`), never fresh fallback |
| POST | `/api/processes/:id/compact` | Idle provider result or durable `{ state: "queued" | "running", taskId }`; repeated pending requests retain the original instructions; execution validates the latest provider/session |
| DELETE | `/api/processes/:id/compact` | Cancel queued compaction only; `409 COMPACTION_NOT_QUEUED` after execution starts; later messages continue |
| PUT | `/api/processes/:id/auto-compact` | Any chat mode; body `{ enabled, thresholdTokens }`, finite positive safe-integer absolute tokens (default 700000, per-chat OFF); invalid/percentage settings → `400`. Returns `{ autoCompact }`; explicit PUT replaces unsupported persisted state. A change clears pause/failure streak; never compacts by itself. Generic metadata writes cannot write `autoCompact` |
| POST | `/api/processes/:id/auto-compact/resume` | Any chat. Clear pause/failure streak; `409 AUTO_COMPACT_NOT_CONFIGURED` when unset, `409 AUTO_COMPACT_UNSUPPORTED_STATE` for invalid/percentage state (explicit valid PUT required). Never compacts immediately; the next persisted response checks `currentTokens > thresholdTokens`, independent of model limit |
| GET/PUT | `/api/processes/:id/pad` | Owner-scoped via `?workspace=`; live default-off `features.chatPad` (`404 CHAT_PAD_DISABLED`, pads retained). GET returns `{ rows, note, revision }`, empty revision 0 if unset. PUT `{ rows, note, expectedRevision }` replaces the pad with user edits and emits the process SSE `pad-updated` event (`editor: 'user'`); stale revision → `409 revision-conflict` with current rows/note/revision at top level. Invalid input/lengths → `400`. Storage keys the `chat-pads` documents collection by the resolved process's workspace and canonical ID; forks start empty |
| POST | `/api/processes/:id/move` | Body `{ workspaceId }`. Copies the chat into that workspace (transcript and title, no provider session, working directory = the workspace's `rootPath`), archives the source with `metadata.movedToProcessId`/`movedToWorkspaceId`, and broadcasts `process-added`. Unknown process/workspace → `404`; same workspace or bot-controlled → `400`; running/queued → `409`. Client: `processes.move`. Used by the Projects shell's Context tab |
| POST | `/api/processes/:id/turns/:turnIndex/rewind` | Native-anchor rewind in active provider segment, serialized with admission. Earlier segment → `409 CROSS_PROVIDER_REWIND_UNAVAILABLE`; non-idle → `409 CONVERSATION_NOT_IDLE` |
| POST | `/api/processes/:id/note` | Retarget Notes chat; normalized relative path must remain in workspace notes root and bound section (`400` otherwise). See [spa/notes.md](spa/notes.md) |
| POST | `/api/processes/:id/ask-user-response` | Resolve batch with answered, skipped or needs-context-deferred answers |
| POST | `/api/processes/:id/cancel` | Cancel running process |
| POST | `/api/processes/:id/usage-limit-retry/now` | Fire the chat's pending usage-limit auto-retry now (`404` when none). See [cron.md](cron.md#wakeup-execution-flow) |
| DELETE | `/api/processes/:id/usage-limit-retry` | Cancel the pending usage-limit auto-retry and clear `metadata.usageLimitRetry` (`404` when none) |
| POST | `/api/processes/:id/promote-to-ralph` | Promote a completed ask-mode chat to a Ralph session ([ralph.md](ralph.md)) |
| PATCH | `/api/processes/:id/pin` | Pin/unpin process |
| PATCH | `/api/processes/:id/archive` | Archive/unarchive |
| PATCH | `/api/processes/:id/resolve` | Projects look: `{resolved}` stores `metadata.threadResolution = {resolved, at: now}` (summaries carry it as `resolution`); a chat with activity after a Resolve shows its live stage again. `400` missing flag, `404` unknown chat |
| GET | `/api/processes/:id/turns/pinned` | Independent pinned-turn list; paging-enabled reads validate owning `workspace` without full-history hydration |
| DELETE | `/api/processes/:id/turns/:idx` | Soft-delete turn |
| PATCH | `/api/processes/:id/turns/:idx/restore` | Restore deleted turn |
| PATCH | `/api/processes/:id/turns/:idx/pin` | Pin a turn |
| PATCH | `/api/processes/:id/turns/:idx/archive` | Archive a turn |
| GET | `/api/workspaces/:id/group-pins` | Parent-group pins, newest first |
| PATCH | `/api/workspaces/:id/group-pins/:type/:groupId` | Pin/unpin group only; child metadata untouched |
| PUT | `/api/workspaces/:id/pin-order` | Reorder already-pinned chats/groups in this workspace; 1–500 unique entries, others skipped |
| GET | `/api/workspaces/:id/chat-folders` | Folders in manual order |
| POST | `/api/workspaces/:id/chat-folders` | Create at top; validate name/color |
| PATCH | `/api/workspaces/:id/chat-folders/:folderId` | Rename/recolor/reorder folder; run-group IDs → `404` |
| DELETE | `/api/workspaces/:id/chat-folders/:folderId` | Delete folder and unfile chats, retaining conversations |
| PATCH | `/api/processes/:id/folder` | File one process into a folder, or unfile with `folderId: null`. One folder per process. `400` when the folder belongs to another workspace |
| POST | `/api/processes/folder` | Batch file/unfile. Body `{ ids, folderId }`; ids that no longer exist are skipped and omitted from `updated` |

## Quick Ask Side-notes

Repo-scoped annotations outside conversation history; all routes take `?workspace=<id>`. `features.quickAskSidenotes` defaults on (`404` off); threads cap at 10 turns. See [spa/chat-conversation.md](spa/chat-conversation.md).

| Method | Path | Description |
|--------|------|-------------|
| GET | `/api/processes/:processId/sidenotes?workspace=<id>` | List side-notes → `{ sidenotes }` |
| POST | `/api/processes/:processId/sidenotes?workspace=<id>` | Ask about selected turn text; persist annotation (`201`); AI failure/unavailable → `502`/`503` |
| POST | `/api/processes/:processId/sidenotes/:id/follow-up?workspace=<id>` | Append grounded answer to stored thread; empty → `400`, missing → `404`, cap → `409`, AI failure → `502`/`503` |
| DELETE | `/api/processes/:processId/sidenotes/:id?workspace=<id>` | Delete one side-note (`204`; `404` when missing) |

## PR repair monitors

Trigger infrastructure is always wired; monitors exist only for explicitly
authorized owner-workspace PRs. Missing/`ci` repair scope
authorizes CI only; explicit `ci-and-conflicts` upgrades a matching monitor without
resetting history. Repairs share durable PR writer admission and never bypass merge
policies. See [LLM tools](llm-tools.md#create_pull_request) for polling invariants.

These PR watches are served by `AutomationService` as chat automations (`rpc/chat-automations.ts` over `triggers/trigger-ops.ts`), not REST: `CreateAutomation{ chat_id, automation.triggers = [pull_request] }` creates or reuses the chat's watch (`fix_conflicts` = `ci-and-conflicts`); with `run_once` it sends one manual CI repair without conflict authority or polling. `UpdateAutomation` mask `state` pauses/resumes, `DeleteAutomation` disarms (a watch with a fix in flight is kept, disarmed, until it lands). Bound (legacy Sentinel) triggers are never listed. Dashboard: `triggersApi(client)` in `api/chatAutomations.ts`.

## Task Groups

Generic parent/child task registry shared by Ralph and Dreams. Always registered (no feature flag).

| Method | Path | Description |
|--------|------|-------------|
| GET | `/api/workspaces/:id/task-groups` | Visible task-group summaries (group record + child links with roles). `type=` filters by group type; `includeHidden=true` includes linkage-only groups (Dream runs) |
| GET | `/api/workspaces/:id/task-groups/:groupId` | One summary; `404` when unknown |

## Queue

| Method | Path | Description |
|--------|------|-------------|
| GET | `/api/queue` | Queued/running tasks and pause markers |
| GET | `/api/queue/models` | Resolved default-provider model IDs and Auto routing diagnostics when enabled |
| GET | `/api/queue/:id` | Task or durable process-history reconstruction |
| GET | `/api/queue/history` | Live + durable history; Dream records retain analyzer/critic process IDs |
| POST | `/api/queue` | Enqueue with [Provider overrides](#provider-overrides); Ask/Autopilot or internal Ralph routing. `chatStyle` persists; omitted uses server default, explicit `default` injects nothing. `config.prGate.autoMerge` starts a persisted PR chain |
| POST | `/api/workspaces/:id/queue/generate` | Enqueue a Generate Plan chat task with Ask semantics. Accepts `provider`, `model`, `reasoningEffort` through the shared chat validation path |
| POST | `/api/queue/:id/retry` | Fresh-chat restart of failed/cancelled Ask/Autopilot, preserving images/workspace. Optional provider resets AI defaults/routing. `201` task; unsupported non-chat/orchestrated runs or non-failed source → `409` |
| POST | `/api/queue/pause` | Pause queue processing globally or per repo (`workspace`/`repoId` query). Body: empty for indefinite, `{ durationHours }` (number in `(0, 24]`), or `{ until }` timestamp |
| POST | `/api/queue/resume` | Resume queue processing globally or per repo |
| POST | `/api/queue/repo-gate/release` | Release the active implement-plan PR gate for the required `workspace`/`repoId` query and resume that repo. Returns `409` when the repo has no active gate |
| POST | `/api/queue/pause-autopilot` | Pause automatic autopilot admission globally or per repo; same timed-pause body as `/api/queue/pause` |
| POST | `/api/queue/resume-autopilot` | Resume automatic autopilot admission globally or per repo |
| POST | `/api/queue/task-delay` | Global/per-repo cooldown for `all`/`autopilot`: 1–1440 integer minutes, null clears |
| POST | `/api/queue/task-delay/skip` | Release active cooldown, retain configuration; global/per-repo |
| POST | `/api/queue/pause-marker` | Insert after queue index, optional repo and `(0,24]` hours; timer starts on consumption, omitted duration needs manual resume |
| DELETE | `/api/queue/pause-marker/:markerId` | Remove a queued pause marker before the executor reaches it |
| DELETE | `/api/queue/:id` | Cancel a queued or running task |

## Ralph Sessions

All launch/continue/resume bodies take [Provider overrides](#provider-overrides); an explicit `config.effortTier` suppresses recovered model/reasoning-effort unless those fields are also explicit.

| Method | Path | Description |
|--------|------|-------------|
| POST | `/api/processes/:id/ralph-start/approval` | Source-owned native cross-target approval reservation and admitted execution acknowledgment; stable request identity, goal revision validation |
| GET | `/api/ralph-launch/capabilities` | Version-1 native grilling and approved-Start support; availability follows `ralph.enabled` |
| POST | `/api/processes/:id/ralph-start` | Explicit Start after grilling; managed interviews require goalRevision; optional worktree created before queue admission, reused for iterations/resume/final-check |
| POST | `/api/ralph-launch` | Optional entryPoint grill/execute (omitted means direct execute); native approved launches accept stable requestId; optional goal `folderPath`, execution `workingDirectory` (defaults via `workspaceId`), custom `title` (trimmed, 80 chars), target-server worktree opt-in |
| GET | `/api/workspaces/:wsId/ralph-sessions/attention` | Awaiting-input count, independent of seen-state |
| GET | `/api/workspaces/:wsId/ralph-sessions/:sessionId` | Journal, progress, files and recovered resume defaults |
| POST | `/api/workspaces/:wsId/ralph-sessions/:sessionId/continue` | Extend a completed session (CAP_REACHED or NO_SIGNAL) by N iterations, preserving the prior concrete provider/model when recoverable |
| POST | `/api/workspaces/:wsId/ralph-sessions/:sessionId/new-cron` | New goal cron after RALPH_COMPLETE, preserving prior provider/model when recoverable |
| POST | `/api/workspaces/:wsId/ralph-sessions/:sessionId/resume` | Resume a stuck executing session (no in-flight task), preserving prior provider/model/reasoning-effort when recoverable |
| POST | `/api/workspaces/:wsId/ralph-sessions/:sessionId/input` | Submit index-aligned answers and enqueue next iteration; wrong phase/duplicate → `409` |
| POST | `/api/workspaces/:wsId/ralph-sessions/:sessionId/stop` | Stop awaiting-input as `USER_STOPPED`; retain Submit PR |
| POST | `/api/workspaces/:wsId/ralph-sessions/:sessionId/submit-pr` | Submit completed-session commits through Autopilot using workspace defaults; incomplete/in-flight/duplicate submit → `409` |

## Native Copilot Sessions

Read-only server-local CLI store; `features.nativeCliSessions` defaults off. No native-store writes; explicit import alone adds CoC history. HTTP `200` reports `feature-disabled` or `db-missing`/`db-invalid`. Workspace scope matches cwd root/descendants or case-insensitive origin repository. `client.nativeCopilotSessions`.

| Method | Path | Description |
|--------|------|-------------|
| GET | `/api/workspaces/:id/native-copilot-sessions` | Newest-first list with text/session/branch/date filters, limit 50/max 200, offset. `scope=all` import picker bypasses workspace/dedup hiding and tags existing imports; absent FTS yields no text hits, not failure |
| GET | `/api/workspaces/:id/native-copilot-sessions/:sessionId` | Metadata, turns and reconstructed conversation (JSONL, else text-only DB fallback); unknown/out-of-workspace → `404` |
| POST | `/api/workspaces/:id/native-copilot-sessions/:sessionId/import` | Import any native session as resumable completed chat in selected workspace; `201` new, `200` existing, disabled/unknown → `404`, unreadable DB → `503` |

## Native CLI Sessions

Unified read-only Copilot/Codex/Claude views, same live gate; `client.nativeCliSessions`. Provider defaults to Copilot. HTTP `200` reports `feature-disabled` or `store-missing`/`store-invalid`; workspace SDK IDs are deduplicated. Copilot uses SQLite search; Codex/Claude scan JSONL (`searchIndexAvailable: false`).

| Method | Path | Description |
|--------|------|-------------|
| GET | `/api/workspaces/:id/native-cli-sessions?provider=copilot\|codex\|claude` | Filtered/paginated workspace list, provider/search strategy/counts; unknown/planned provider → `400` |
| GET | `/api/workspaces/:id/native-cli-sessions/:sessionId?provider=copilot\|codex\|claude` | Provider-tagged metadata and reconstructed conversation; invalid provider → `400`, unknown/out-of-workspace → `404` |

## Dreams

Workspace-scoped; `dreams.enabled` defaults off and generation needs workspace opt-in. Cards record review intent/artifact links, never mutate other domains. See [spa/routes.md](spa/routes.md).

| Method | Path | Description |
|--------|------|-------------|
| GET | `/api/workspaces/:id/dreams/cards` | Visible cards by default. `includeHidden=true` adds candidate/approved/dismissed/converted/superseded history; `status=visible,approved` filters |
| GET | `/api/workspaces/:id/dreams/cards/:cardId` | Card detail: source ranges, confidence, fingerprint, dedup rationale |
| POST | `/api/workspaces/:id/dreams/run` | Enqueue read-only `dream-run` (`202`); AI/threshold/limit/timeout controls; persist analyzer/critic links |
| POST | `/api/workspaces/:id/dreams/cards/:cardId/approve` | Mark a visible card approved (intent only, no next action) |
| POST | `/api/workspaces/:id/dreams/cards/:cardId/dismiss` | Dismiss a visible card, optionally recording `dedupRationale` |
| POST | `/api/workspaces/:id/dreams/cards/:cardId/convert` | Mark a visible/approved card converted with `{ artifactType, artifactId, artifactUrl? }` |
| POST | `/api/workspaces/:id/dreams/cards/:cardId/supersede` | Mark a candidate/visible card superseded with required `dedupRationale` and optional `supersededByCardId` |

## Decisions

Always registered; evaluates caller-supplied state without repository reads, independently of chat-provider defaults.

| Method | Path | Description |
|--------|------|-------------|
| POST | `/api/workspaces/:id/decisions/evaluate` | Noul/Choice/Score evaluation; isolated fixed-model Copilot, no MCP/tools/permissions, 120s timeout per initial/repair attempt and disconnect abort. ≤256 KiB/64 questions, unsafe keys rejected; `typesafe` → `501`, failure/unavailable/timeout → `502`/`503`/`504` |

## Schedules

A schedule is a saved prompt (or script) plus its triggers: an optional `cron`, an optional API trigger, optional repo `events`, and Run now. A schedule with none of them runs only by hand. All paths are under `/api/workspaces/:id/schedules`.

| Method | Path | Description |
|--------|------|-------------|
| GET/POST | `` | List / create (`cron` and `events` optional) |
| PATCH/DELETE | `/:scheduleId` | Update (`cron: null` / `events: null` remove them) / delete |
| POST | `/:scheduleId/run` | Run now; optional `{ text }`. Resolves when the run ends |
| POST/DELETE | `/:scheduleId/api-token` | Turn on or rotate the API trigger (`201 { token, schedule }`, token shown once) / turn it off |
| POST | `/:scheduleId/fire` | API trigger: `Authorization: Bearer <token>`, optional `{ text }` (≤64 KiB) → `202 { status: 'started', runId, processId }` or `{ status: 'queued', position }` |
| GET | `/:scheduleId/history` | Run history; each run has `trigger` (`cron`/`api`/`event`/`manual`) and an optional one-line `summary` |
| GET | `/:scheduleId/events` | Repo-event `source` status (`idle`/`ok`/`unavailable`/`error`, `repo`, `reason`) and `skips` (events that matched but started no run, 7 days) |
| POST | `/:scheduleId/move` | Move between user storage and the repo's `.github/schedules/` |
| POST | `/refine` | AI-refine prompt-routine instructions (`{ instructions, hint?, model? }` → `{ refined, raw }`) |

Prompt schedules use Ask/Autopilot (`plan` aliases Ask). Optional provider persists into queued runs; empty uses server default. Invalid provider → `400` on create, ignored in repo YAML.

The fire route checks the token (SHA-256 hash, constant-time) before reading the body: bad or missing token → `401`, paused schedule → `409`, over 30 fires an hour or more than 3 fires waiting behind a running run → `429`, body too large → `413`. Only the hash is stored: in the user schedule's YAML, or for repo schedules in the machine-local `repo-schedule-overrides.json`, never in `.github/schedules/`. Fire and Run now `text` reaches the agent inside an `<automation-fire-payload>` block marked as untrusted data, so the instruction file must say what to do with it.

Repo `events` are `{ event, actions?, filters? }` triggers (shape and validation in `coc-client` `repo-events.ts`): `pull_request`, `issues`, `release` and `workflow_run`, with GitHub's action names and `field`/`op`/`value` filters (`equals`, `contains`, `starts_with`, `one_of`, `not_one_of`, `matches`). `RepoEventPoller` (`server/schedule/repo-events/`) polls the workspace's origin every 60 s, only for workspaces with an active schedule that has events. A github.com origin is read with ETags and the GitHub token from the providers config (all four kinds). An Azure DevOps origin (`dev.azure.com` or `*.visualstudio.com`) supports `pull_request` only: the newest 100 PRs, read with the host's Azure CLI sign-in, mapped to GitHub's vocabulary (`active` = open, `completed` = merged, `abandoned` = closed, `refs/heads/` stripped from branches, `repo` = `project/repo`). The ADO list has no last-updated time, so a change is dated when a poll first sees it (`repo-event-source.ts` holds the provider dispatch). The first read records a baseline. Each (schedule, event) fires once (receipts in the `documents` table). Event fires cap at 20 an hour per schedule and share the API trigger's queue. While a run fired for a PR or issue is going, and 2 minutes after, more events on that item are skipped (loop guard). The event JSON goes in the untrusted payload block; the prompt also names the event, repo, number and URL. A schedule's `chatPolicy` (`new-per-run` default, or `one-per-item`) decides the chat: with `one-per-item`, a PR or issue event run continues the chat the item's last run used (map in the `repo-event-item-chats` collection, kept 30 days; `server/schedule/schedule-item-chats.ts`) as a follow-up turn, unless that chat is deleted, archived or busy, in which case a new chat starts and becomes the item's chat. Release and workflow-run events always start a new chat.

Repo automation files (`.github/schedules/*.yaml`) hold their timer and events in a GitHub Actions style `on:` block (`server/schedule/repo-schedule-on.ts`): `schedule: "<cron>"` plus one map per event kind with `types: [...]` (the actions) and filter fields, where a value is `equals`, a list is `one_of`, and `{ <op>: value }` names any other operator. Top-level `chatPolicy: one-per-item` sets the chat policy. A file with top-level `cron`/`events`, an unknown key or an invalid filter is skipped with a warning. A YAML map holds one entry per event kind, so PATCH or a move to the repo with two triggers of one kind → `400`.

## Tasks

| Method | Path | Description |
|--------|------|-------------|
| GET/POST | `/api/workspaces/:id/tasks` | List tasks / create task file |
| GET/PUT/DELETE | `/api/workspaces/:id/tasks/:path` | Read / update / delete task |

## Comments

Task file, diff and note comments share one route family; a target is `(kind, key)` in the query. `kind=file` keys by task file path, `kind=diff` by the diff storage key (SHA-256 of the diff context; create takes the `context` in the body instead of a key), `kind=note` by note path plus an optional `root` query for multi-root notes (create takes `{ anchor, comment }`), `kind=artifact` by artifact or canvas record id (create takes `{ selectedText ≤500, comment ≤4000 }`; status `open`, `sent` or `resolved`; no resolve, the artifact panel sends open comments to the owning chat and marks them `sent`). `server/comments/comment-routes.ts` holds the routes and does every read-modify-write; each kind plugs in a `CommentKindHandler` (`createTaskCommentKind`, `createDiffCommentKind`, `createNoteCommentKind`, `createArtifactCommentKind`) that reads and writes a target's list; a kind whose store can lock also supplies `update` so the read-modify-write is one step (artifact comments, under the record lock). Kind `read`/`write` throw `CommentRequestError` for client errors (a note outside its root is 403, an unconfigured root 400, an unknown workspace 404). Diff changes broadcast `diff-comment-updated`. The typed client is `client.comments` (a note key is `{ key, root }`).

| Method | Path | Description |
|--------|------|-------------|
| GET | `/api/workspaces/:id/comments?kind=&key=` | Comments on one target; `kind=diff` without `key` lists the workspace (`?oldRef=&newRef=` filters) |
| POST | `/api/workspaces/:id/comments?kind=&key=` | Create → `201 { comment }`; diff: no key, `scope: 'file'` for a whole-file comment |
| GET/PATCH/DELETE | `/api/workspaces/:id/comments/:cid?kind=&key=` | One comment / update / delete (`204`) |
| POST | `/api/workspaces/:id/comments/:cid/replies?kind=&key=` | Add reply → `201 { reply }` |
| PATCH/DELETE | `/api/workspaces/:id/comments/:cid/replies/:rid?kind=&key=` | Edit reply `text` → `200 { reply }` / delete (`204`) |
| POST | `/api/workspaces/:id/comments/:cid/ask-ai?kind=&key=` | One-shot AI answer (`commandId`, `customQuestion`); stored as `aiResponse` plus an AI reply |
| POST | `/api/workspaces/:id/comments/resolve?kind=&key=` | Start a Resolve with AI chat → `202 { taskId, totalCount? }`. File and note: need `key` and `documentContent`, optional `commentId` (else every open comment). Diff: `oldRef`/`newRef` plus optional `filePath` or `commentId` |
| GET | `/api/workspaces/:id/comments/counts?kind=` | `{ counts }`: file per task path; diff per file in a range (`oldRef`, `newRef`, `status`); not for notes (400) |
| GET | `/api/workspaces/:id/comments/totals?kind=diff&commits=` | `{ totals }` per commit (`status` filter) |

## Notes

Read/write/search/image endpoints (and note comments, see [Comments](#comments)) accept an optional `root` query or body param scoping to a specific notes root; omit it for the default managed root. Page create and rename normalize filenames by appending `.md` when absent; mutation responses return the effective path.

| Method | Path | Description |
|--------|------|-------------|
| GET/POST | `/api/workspaces/:id/notes` | Note tree / create note |
| POST | `/api/workspaces/:id/notes/ai-create` | Enqueue AI note creation. Body: `prompt`, optional `chatTaskId`, optional inherited `lensChat` marker when Lens Chat mode is active |
| GET/PUT/DELETE | `/api/workspaces/:id/notes/:path` | Read / update / delete note |
| GET | `/api/workspaces/:id/notes-git/status` | Default-root Git status/divergence, no fetch. `hasUpstream` is a local ref check; push/sync additionally require configured `notesGit.remoteUrl` |
| POST | `/api/workspaces/:id/notes-git/commit` | Git commit (default root only) |
| GET/POST/DELETE | `/api/workspaces/:id/notes/roots` | List configured + task-derived roots; add / remove a repo-folder root |
| POST/GET | `/api/workspaces/:id/notes/image` | Upload/serve images ≤10 MB or PDFs ≤50 MB; serve cached paper PDFs, never text extraction sidecars |
| GET | `/api/workspaces/:id/notes/chat-bindings` | Bindings keyed by note or section folder |
| GET/PUT/DELETE | `/api/workspaces/:id/notes/chat-bindings/by-path?path=` | Read/remove binding; PUT widens existing chat to section scope, without enqueue |
| POST | `/api/workspaces/:id/notes/paper-ingest` | Cache arXiv PDF/text in selected root; UI auto-interception flag does not gate this route |

### Multi-Root Notes

Default managed root plus ≤10 configured workspace-repo subfolders and protected task-derived roots. Opaque task IDs resolve server-side per workspace; client paths are not authority. Non-default operations reject absolute/drive/UNC/parent paths and canonical symlink escapes; scans omit symlinks. Task roots do not consume the limit or modify settings. Git routes use only the default root; sidecars for workspace files stay in workspace data. See [spa/notes.md](spa/notes.md).

## Skills

| Method | Path | Description |
|--------|------|-------------|
| GET | `/api/workspaces/:id/skills` | Priority-merged workspace/global/configured/auto-detected skills; earlier source wins |
| GET | `/api/workspaces/:id/skills/:name` | Skill detail from any merged source, same folder settings and precedence as the list route |
| POST | `/api/workspaces/:id/skills/install` | Install skill |
| GET | `/api/workspaces/:id/skills/:name/file?path=<rel>` | Read a file inside a skill folder |
| DELETE | `/api/workspaces/:id/skills/:name` | Delete skill |
| GET | `/api/skills` | List global skills |
| POST | `/api/skills/install` | Install global skill |
| GET | `/api/skills/config` | Disabled skills, managed directory and global folder-source settings |
| PUT | `/api/skills/config` | Save disabled skills and optional extra folders/auto-detection; invalidate source caches |
| GET | `/api/skills/effective-paths` | Read-only search-order diagnostics; optional known `workspaceId` adds repo sources, unknown falls back to global-only |

Only managed install sources are writable; extra/auto-detected folders are read-only. Resolution/settings: [admin-config.md](admin-config.md).

## Memory

| Method | Path | Description |
|--------|------|-------------|
| GET/PUT | `/api/memory/config` | Read/update memory configuration |
| GET/PUT | `/api/memory/bounded/:level` | Read/write bounded memory |
| DELETE | `/api/repos/:repoId/memory` | Wipe repo memory |
| GET | `/api/repos/:repoId/memory/entries` | List memory entries |

## Pull Requests

Follows [Origin scoping](#origin-scoping). Detail and subresource TTLs are per origin/PR; patch requests fetch current bytes through the selected clone. See [spa/git-and-prs.md](spa/git-and-prs.md).

| Method | Path | Description |
|--------|------|-------------|
| GET | `/api/origins/:originId/pull-requests` | Clone-backed list/diff stats; warmed 60-min cache. `scope=team` filters origin roster before pagination; gated Team auto-classification may enqueue missing results |
| GET | `/api/origins/:originId/pull-requests/:prId` | Detail/base/head SHAs, 10-min cache; force refresh invalidates this PR's cached subresources |
| GET | `/api/origins/:originId/pull-requests/:prId/threads` | Comment threads; cached 10 min |
| GET | `/api/origins/:originId/pull-requests/:prId/reviewers` | Reviewers; cached 30 min unless `force=true` |
| GET | `/api/origins/:originId/pull-requests/:prId/commits` | PR commits; cached 30 min |
| GET | `/api/origins/:originId/pull-requests/:prId/checks` | CI/check statuses; cached 10 min |
| GET | `/api/origins/:originId/pull-requests/:prId/diff` | Plain-text unified diff; current authenticated provider bytes through selected clone |
| GET | `/api/origins/:originId/pull-requests/:prId/diff/files/:path` | Rust-selected provider chunk; `fullContext=true` tries selected checkout, reports current-hunk fallback |
| GET | `/api/origins/:originId/pull-requests/:prId/files/:path/content` | Base/head text from same-origin clone then authenticated provider fallback; rename-aware, binary/symlink/10 MB guards; typed unavailable → `502` |
| GET | `/api/origins/:originId/pull-requests/recent-opened` | Recently opened PR entries for the origin |
| POST | `/api/origins/:originId/pull-requests/recent-opened` | Record validated PR entry |
| DELETE | `/api/origins/:originId/pull-requests/recent-opened/:prNumber` | Remove entry |
| GET | `/api/origins/:originId/pull-requests/coworker-candidates` | Bounded clone-backed author search; `query` ≥2 chars, 2-min cache |
| GET | `/api/origins/:originId/pull-requests/coworker-roster` | Persisted Team roster coworkers |
| POST | `/api/origins/:originId/pull-requests/coworker-roster` | Add/update roster entry |
| DELETE | `/api/origins/:originId/pull-requests/coworker-roster/:coworkerKey` | Remove a coworker by provider id or displayName fallback key |
| POST | `/api/origins/:originId/pull-requests/team-auto-classification` | Gated low-priority classification of loaded Team PRs; concrete workspace required, ≤10 new enqueues, origin results |
| GET | `/api/origins/:originId/pull-requests/review-history` | Cached PR review history |
| POST | `/api/origins/:originId/pull-requests/review-history/refresh` | Clone-backed refresh of origin review history |
| GET | `/api/origins/:originId/pull-requests/suggestions` | Cached AI-ranked PR suggestions |
| POST | `/api/origins/:originId/pull-requests/suggestions/refresh` | Clone-backed AI ranking using origin review history |
| GET/PUT | `/api/origins/:originId/pull-requests/:prId/review-progress` | Read/save PR pop-out reviewer progress; `headSha` is required |
| GET/POST | `/api/origins/:originId/pull-request-chat-bindings` | List/create origin PR chat bindings |
| GET/DELETE | `/api/origins/:originId/pull-request-chat-bindings/:prId` | Read/remove one PR chat binding |
| POST | `/api/origins/:originId/pull-request-chat-bindings/:prId/fresh` | Archive/clear PR chat; concrete same-origin workspace required |

## Diff Classification

| Method | Path | Description |
|--------|------|-------------|
| POST | `/api/origins/:originId/classify-diff` | PR classification: `type=pr`, `identifier=<prId>:<headSha>`, concrete workspace; origin result/pending state |
| GET | `/api/origins/:originId/classify-diff` | Poll PR identifier: none/ready/running, optional result |
| POST | `/api/repos/:repoId/classify-diff` | Classify commit/branch-range; PR type rejected |
| GET | `/api/repos/:repoId/classify-diff` | Poll commit/branch-range result under resolved origin; PR type rejected |
| GET | `/api/repos/:repoId/classify-diff/batch-status` | Read-only status for ≤200 commit/branch-range identifiers; PR type rejected |
| GET | `/api/origins/:originId/classify-diff/batch-status` | Read-only status for ≤200 PR identifiers |

## Crons

See [cron.md](cron.md). Gated by `cron.enabled` (default `false`).

| Method | Path | Description |
|--------|------|-------------|
| GET | `/api/workspaces/:id/crons` | List crons for workspace |
| GET | `/api/workspaces/:id/crons/:cronId` | Get single cron |
| PATCH | `/api/workspaces/:id/crons/:cronId` | Update `description`, `prompt`, `intervalMs`, `model` |
| DELETE | `/api/workspaces/:id/crons/:cronId` | Cancel + soft-delete cron |
| POST | `/api/workspaces/:id/crons/:cronId/pause` | Pause cron (body `{ reason? }`) |
| POST | `/api/workspaces/:id/crons/:cronId/resume` | Resume paused cron |
| GET | `/api/crons` | List all crons server-wide |
| GET | `/api/crons/:cronId` | Get a cron by ID |

## MCP Settings

See [mcp-settings.md](mcp-settings.md). `/mcp` (outside `/api`) is CoC's own Streamable HTTP MCP endpoint, gated by `features.mcpServer`; see [CoC as an MCP server](mcp-settings.md#coc-as-an-mcp-server).

| Method | Path | Description |
|--------|------|-------------|
| GET | `/api/workspaces/:id/mcp-config` | Effective + source-separated MCP servers. `?forceReload=true` bypasses cache |
| PUT | `/api/workspaces/:id/mcp-config` | Partial patch of the MCP policy: `enabledMcpServers` and/or `enabledMcpTools`, applied by property presence. Returns the canonical resulting policy |

## Messaging

Server-global connection settings. IC3 direct operations require an explicit region; null/unconfigured makes them unavailable before network access, with no inferred/default region.

| Method | Path | Description |
|--------|------|-------------|
| GET | `/api/messaging/teams/status` | Server-global bridge/MCP/OAuth status, fixed `channelReadBackend: graph`, `outboundBackend` (`graph` default / `mcp`), current `connectionId` (null while disconnected), and observability; `ic3Region: null` means unconfigured. Live answer-relay opt-out is `features.teamsAiAnswerRelay` in admin config (default on); it does not enable/connect the bridge |
| GET/POST | `/api/messaging/teams/channel-binding` | Current connected account/channel binding `{binding,unavailable}` or set `{workspaceId,processId,expectedBinding?}` after Sentinel ownership validation; disconnected or stale expected binding → 409, invalid target → 400 |
| GET | `/api/messaging/teams/channel-binding/sentinels?workspaceId=&offset=` | Owner-verified Sentinel summaries from bounded 100-process pages; returns `{sentinels,nextOffset}` |
| GET | `/api/messaging/teams/ic3-own-commands/status` | Read-only, no-store native own-command connectivity: state, read timestamps, safe failure code/stage/timestamp and optional HTTP status, independent `trouter` health and latest `outboundCompliance` failure (`blocked`/`failed`, safe reason, timestamp), separate from read health. Never authenticates, probes or sends; read success does not prove write access |
| GET | `/api/messaging/teams/reactions/status` | Read-only, no-store native reaction runtime state, safe failure classifier, `trouter` health and latest `outboundCompliance` failure, including rejection-feedback failure and cancellation. No message bodies, identities, policy text, probes or writes |
| GET | `/api/messaging/teams/attempts` | Flag-gated (`features.teamsBridgeObservability`) newest-first safe connection summaries; `?offset=0&limit=20` (limit 1–100) returns `{attempts,total,nextOffset}`. Disabled → 404; invalid pagination → 400 |
| GET | `/api/messaging/teams/attempts/:id` | Flag-gated safe attempt detail: phases, bounded non-routine events, aggregate totals and poll/send health. Unknown UUID → 404; invalid ID → 400 |
| POST | `/api/messaging/teams/server` | Register or update the global `Microsoft Teams` HTTP MCP endpoint; body `{url}` (HTTPS) |
| POST | `/api/messaging/teams/config` | Save bridge settings; optional `outboundBackend: mcp \| graph` selects channel writes only, default Graph; roots/enabled replies always read via Graph. Optional `ic3Region: amer/emea/apac`, null clears, omitted preserves. Invalid → `400`; backend/region changes disconnect/require reconnect; disable stops polling |
| POST | `/api/messaging/teams/direct-message` | Explicit send-only IC3 operation; body `{chatId,recipientId,connectionId,content,contentType: text \| html}`. Requires enabled connected bridge, explicit region/account, current connection and fresh MCP `GetChat`/`ListChatMembers` proof of exact existing 1:1/current-account/intended-recipient membership. Accepted → `201` typed receipt; invalid/options → `400`, unavailable/rejected → `409`, unknown delivery → `502` with `outcome: unknown`. CoC attribution; no mentions/replies, creation, group/channel send, fallback/retry or inbound DM bot; no Graph chat consent |
| POST | `/api/messaging/teams/reconnect` | Connect the enabled bridge with cached MCP discovery OAuth and separately scoped, identity-pinned Graph read/write credentials; validates delegated read consent (`ChannelMessage.Read.All`) and reports sanitized actionable failures without MCP read fallback |
| GET | `/api/messaging/whatsapp/status` | Default-off WhatsApp manager status `{enabled,status,qr,error,groupJid,groupName,deviceName}` |
| POST | `/api/messaging/whatsapp/config` | Save `{enabled?,deviceName?,groupJid?,groupName?}`; enabling connects, disabling disconnects; returns `{ok:true}` |
| POST | `/api/messaging/whatsapp/reconnect` | Reconnect the enabled bot with optional `{repair:true}` to clear auth and return to QR; disabled → 409 |
| GET | `/api/messaging/whatsapp/groups` | Participating groups `{groups:[{jid,name}]}`; disabled → 409, disconnected → 503 |
| POST | `/api/messaging/whatsapp/groups` | Create/bind a group by `{name}`; disabled → 409, disconnected → 503 |

## Work Items

Core storage/cache is canonical-origin scoped; workspace aliases select the concrete clone. Mutations invalidate caches and broadcast both scopes when different. `syncLinks` input is rejected. Use REST/client commands, never direct storage writes. See [spa/work-items.md](spa/work-items.md).

| Method | Path | Description |
|--------|------|-------------|
| GET | `/api/origins/:originId/work-items` | Filtered list, including inherited Epic `tracker`; warmed cache unless force |
| GET | `/api/origins/:originId/work-items/grouped` | Grouped by status, per-group pagination; warmed cache unless `force=true` |
| GET | `/api/origins/:originId/work-items/tree` | Tracker/content/status/type-filtered hierarchy, archive/done controls; warmed cache unless force |
| POST | `/api/origins/:originId/work-items` | Create; root Epic tracker defaults local-only. Provider-backed children create remote item/parent link before local mirror |
| GET | `/api/origins/:originId/work-items/:itemId` | Read work item |
| PATCH | `/api/origins/:originId/work-items/:itemId` | Update fields + optional [plan](#plan-versioning-on-patch); tracker only on root Epics. Provider edits precede local save; stale snapshot needs reviewed sync resolution |
| DELETE | `/api/origins/:originId/work-items/:itemId` | Delete work item |
| GET/PUT | `/api/origins/:originId/work-items/:itemId/plan` | Read/replace current plan; PUT creates immutable non-empty version, optional workspace |
| GET | `/api/origins/:originId/work-items/:itemId/plan/versions` | List immutable plan/content versions |
| GET | `/api/origins/:originId/work-items/:itemId/plan/versions/:version` | Read one version |
| GET | `/api/origins/:originId/work-items/:itemId/plan/versions/compare?base=N&target=M` | Compare two versions for a local-only `work-item`/`goal`. Requires `workItems.workflow.enabled` |
| POST | `/api/origins/:originId/work-items/:itemId/plan/versions/:version/restore` | Restore as new version; local-only work-item/goal, workflow gate required |
| POST | `/api/origins/:originId/work-items/:itemId/plan/refine` | AI-assisted current-plan refinement when a refinement invoker is configured |
| POST | `/api/origins/:originId/work-items/:itemId/execute` | Concrete workspace run, one-shot default; workflow local Goals default Ralph (local work-item/goal only). AI/skill overrides; worktree creation fails before enqueue |
| POST | `/api/origins/:originId/work-items/:itemId/ai-review` | Workflow-gated Review-state local work-item/goal; Ask code review leaves state unchanged |
| POST | `/api/origins/:originId/work-items/:itemId/submit-pr` | Workflow-gated Review-state local change with commits; clean registered clone, `gh` auth, no prior PR required. Success links PR and marks Done |
| POST | `/api/origins/:originId/work-items/:itemId/resolve-comments` | Resolve plan/commit comments through selected clone |
| GET | `/api/origins/:originId/work-items/:itemId/changes` | List plan-version/commit change records; optional `workspaceId` validates the clone. No workspace alias |
| POST | `/api/origins/:originId/work-items/:itemId/changes` | Create open change linked to plan version/task/base HEAD |
| PATCH | `/api/origins/:originId/work-items/:itemId/changes/:changeId` | Update change commits/status/completion/task/base HEAD |
| GET | `/api/origins/:originId/work-items/sync/status?workspaceId=:workspaceId` | Clone provider status; hierarchy + sync gates required. Omitted provider derives from remote; unsupported host reports none |
| POST | `/api/origins/:originId/work-items/import-from-github` | Clone-backed Epic issue/tree import; issue URL must match configured repository |
| POST | `/api/origins/:originId/work-items/import-from-azure-boards` | Clone-backed Epic/tree import; remote org/project precedes config, supplied URL must match |
| POST | `/api/origins/:originId/work-items/:itemId/convert-to-github?workspaceId=:workspaceId` | Publish local root Epic tree as linked GitHub issues |
| POST | `/api/origins/:originId/work-items/:itemId/convert-to-local?workspaceId=:workspaceId` | Detach GitHub mirrors; retain local history/plans/runs, leave remote issues untouched |
| POST | `/api/origins/:originId/work-items/:itemId/request-changes` | Incorporate review comments into plan and transition to ready-to-execute |
| PATCH | `/api/origins/:originId/work-items/:itemId/pin` | Pin/unpin item |
| PATCH | `/api/origins/:originId/work-items/:itemId/archive` | Archive/unarchive item |
| GET | `/api/workspaces/:id/work-items/tree` | Workspace-compatible tree route resolving to the canonical origin |
| GET/POST | `/api/workspaces/:id/work-items` | List/create at workspace's origin |
| GET | `/api/workspaces/:id/work-items/grouped` | Grouped list at workspace's origin |
| GET/PATCH/DELETE | `/api/workspaces/:id/work-items/:itemId` | Read/update/delete at workspace's origin |
| POST | `/api/workspaces/:id/work-items/:itemId/request-changes` | Review-comment plan update |
| PATCH | `/api/workspaces/:id/work-items/:itemId/pin` | Pin/unpin |
| PATCH | `/api/workspaces/:id/work-items/:itemId/archive` | Archive/unarchive |
| GET/PUT | `/api/workspaces/:id/work-items/:itemId/plan` | Read/replace immutable plan |
| GET | `/api/workspaces/:id/work-items/:itemId/plan/versions` | List versions |
| GET | `/api/workspaces/:id/work-items/:itemId/plan/versions/:version` | Read version |
| GET | `/api/workspaces/:id/work-items/:itemId/plan/versions/compare?base=N&target=M` | Workflow-gated version compare |
| POST | `/api/workspaces/:id/work-items/:itemId/plan/versions/:version/restore` | Workflow-gated restore as new version |
| POST | `/api/workspaces/:id/work-items/:itemId/plan/refine` | AI plan refinement |
| POST | `/api/workspaces/:id/work-items/:itemId/execute` | Run through this concrete workspace |
| POST | `/api/workspaces/:id/work-items/:itemId/ai-review` | Workflow-gated AI review |
| POST | `/api/workspaces/:id/work-items/:itemId/submit-pr` | Workflow-gated PR submission |
| POST | `/api/workspaces/:id/work-items/:itemId/resolve-comments` | Resolve comments in this clone |
| GET | `/api/workspaces/:id/work-items/sync/status` | Remote-derived provider status |
| POST | `/api/workspaces/:id/work-items/import-from-github` | Import GitHub Epic tree |
| POST | `/api/workspaces/:id/work-items/import-from-azure-boards` | Import Azure Boards Epic tree |
| POST | `/api/workspaces/:id/work-items/:itemId/convert-to-github` | Publish local Epic tree |
| POST | `/api/workspaces/:id/work-items/:itemId/convert-to-local` | Detach GitHub mirror |
| POST | `/api/workspaces/:id/work-items/from-chat` | Create item from chat |

### Work Item chat bindings

Shape per [Chat bindings](#chat-bindings); workspace-scoped callers resolve to their origin and migrate workspace rows on access.

| Method | Path | Purpose |
|--------|------|---------|
| GET | `/api/origins/:originId/work-item-chat-bindings` | List bindings for the origin |
| GET | `/api/origins/:originId/work-item-chat-bindings/:workItemId` | Read one; `404` when none |
| POST | `/api/origins/:originId/work-item-chat-bindings` | Create/replace; optional workspace validated against origin |
| DELETE | `/api/origins/:originId/work-item-chat-bindings/:workItemId` | Remove (missing is a no-op) |
| POST | `/api/origins/:originId/work-item-chat-bindings/:workItemId/fresh` | Archive/clear chat; concrete same-origin workspace required |
| GET/POST | `/api/workspaces/:id/work-item-chat-bindings` | List/create origin bindings through workspace |
| GET/DELETE | `/api/workspaces/:id/work-item-chat-bindings/:workItemId` | Read/remove binding |
| POST | `/api/workspaces/:id/work-item-chat-bindings/:workItemId/fresh` | Archive/clear chat through workspace |

### Tracker identity

Root Epics own `tracker.kind`: `local-only`, `github-backed`, or `azure-boards-backed`. Descendants inherit identity; individual mirrors retain provider IDs/revisions, never credentials. Tracker edits on non-root items and public `syncLinks` are invalid.

### Provider sync

`workItems.sync.enabled` defaults off: local saves persist, provider writes/pollers stop. A changed live snapshot yields `WORK_ITEM_SYNC_CONFLICT`; reviewed retry supplies GitHub `acknowledgedRemoteUpdatedAt` or Azure `acknowledgedRemoteRevision`, which must still match. Provider-owned fields sync; plans/history/runs/commits stay local. Pollers act only on imported workspace roots and may prune deleted remote trees.

### Provider registration and mapping

GitHub/Azure visibility derives from the workspace remote host, not configuration alone. Auth uses external `gh`/Azure CLI, without stored tokens/PATs. Azure remote org/project precedes configured fallback; conflicting values produce mismatch status. Operations use explicit imports/conversions and background polling, not a manual pull endpoint.

### Plan versioning on PATCH

PATCH accepts fields plus `plan.content` (non-whitespace Markdown), creating the next immutable version/change and updating current-version pointers. PUT plan uses the same requirement; restore creates a new version. Runs carry the exact `planVersion`.

### Execution routes

Origin `/execute`, `/submit-pr`, `/ai-review`, `/resolve-comments` require same-origin `workspaceId` in body/query. Queue, Git, task/comment files use that clone; history/changes/cache/events use origin. Workspace aliases supply the clone through `:id`; changes and AI authoring remain origin-only. Workflow Goal grilling is queue-driven, not a separate endpoint.

### AI Authoring

`workItems.aiAuthoring.enabled` defaults off. Origin-only routes require body `workspaceId` for concrete clone context. Draft generation is ephemeral (clarification or draft); explicit apply persists with revision gates.

| Method | Path | Description |
|--------|------|-------------|
| POST | `/api/origins/:originId/work-items/ai-draft` | Draft new item from prompt; ≤3 clarification rounds |
| POST | `/api/origins/:originId/work-items/:itemId/ai-draft` | Draft improvement to fields/goal/child tasks |
| POST | `/api/origins/:originId/work-items/:itemId/ai-draft/apply` | Generate/apply local work-item version; AI authoring + workflow gates. `baseUpdatedAt`/optional `baseContentVersion` checked before and after generation; stale → `409 WORK_ITEM_AI_DRAFT_STALE` |

## Seen State

| Method | Path | Description |
|--------|------|-------------|
| GET/PATCH | `/api/workspaces/:id/seen-state` | Get / update seen state |
| DELETE | `/api/workspaces/:id/seen-state/:processId` | Clear process seen state |
| GET | `/api/workspaces/:id/seen-state/count` | Unseen count |
| GET | `/api/workspaces/:id/history` | Terminal process history (`limit` ≤200, `offset`, `type`) with injected `seenAt`; `unseen=true` pages over rows whose seen stamp differs from their completion time (older servers ignore it and return every row) |

## LLM Tools

| Method | Path | Description |
|--------|------|-------------|
| GET/PUT | `/api/workspaces/:id/llm-tools-config` | Get / update tool config |

## Voice

Gated by `voice.enabled` (live, default off). The dashboard posts to the server that serves it, never a remote clone; transcription runs on that machine only (`src/server/voice/`).

| Method | Path | Description |
|--------|------|-------------|
| GET | `/api/voice/status` | Engine readiness (`whisper-cpp` binary found, model downloaded; or Foundry Local found on loopback) with a fix-it `problem` |
| POST | `/api/voice/transcribe` | Body: 16 kHz mono WAV (≤25 MB) → `{ text }`. whisper.cpp downloads `voice.model` into `<dataDir>/voice/models/` on first use; 503 carries setup hints |

## Admin

| Method | Path | Description |
|--------|------|-------------|
| GET | `/api/admin/config` | Full server config |
| GET | `/api/admin/system-prompts` | System prompt templates |
| GET | `/api/admin/db/tables` | SQLite table list |
| GET | `/api/admin/db/tables/:name` | Query table data |
| GET | `/api/admin/browser-approved-sites` | Always-allowed browser control sites |
| DELETE | `/api/admin/browser-approved-sites/:site` | Remove an always-allowed site (404 if absent) |

## Real-Time

| Protocol | Path | Description |
|----------|------|-------------|
| WebSocket | `/ws` | Process events (workspace-scoped, file subscriptions) |
| WebSocket | `/ws/terminal` | Terminal PTY sessions |
| SSE | `/api/processes/:id/stream` | GET named JSON events; initial conversation snapshot, live output, heartbeat, terminal status + `done`. `?warm=1` sends only warm status/heartbeats, stays open across terminal status |

Streams belong to the owning server/clone. SSE framing preserves split UTF-8 and multiline data; native CLI session endpoints are JSON transcript views, not live streams. REST CORS reflects only loopback origins; WebSocket rejects non-loopback browser origins. See [streaming-architecture.md](streaming-architecture.md).

## Remote Servers

| Method | Path | Description |
|--------|------|-------------|
| GET/POST | `/api/servers` | List / register remote servers |
| DELETE | `/api/servers/:id` | Remove server |
| POST | `/api/servers/:id/test` | Test connection |
| POST | `/api/servers/:id/connect` | Connect (DevTunnel) |
| POST | `/api/servers/:id/disconnect` | Disconnect |
| POST | `/api/servers/cherry-pick-transfer` | Export/apply oldest-first commit(s) across selected server/workspace pair; omitted/local server means current, remote must be online/registered. Propagate dirty/conflict/counts; omit effective URLs/local paths |
| GET | `/api/remote-delegations/capabilities` | No-store `{ version: 1, results: true, senderPolling: true, serverIdentity }` once the result lifecycle is composed; the origin requires `senderPolling` before reserving tracked work |
| POST | `/api/remote-delegations/follow-up` | Sender-only exact-owner queued admission `{ claim, intent }`; first claim binds the secret digest; strict content/mode/model/effort body, destination-owned correlation, no steering/provider switch. Durable accepted/rejected/uncertain/dispatching receipt → 202; malformed/mismatched claim or intent → 400 (not admitted), key bound to another secret → 403, unavailable admission → 503 |
| POST | `/api/remote-delegations/launch` | Sender-only `{ claim, intent }` for ordinary chat or native Ralph grill/execute; strict content/goal/AI/title/priority body, destination-owned task/session/workspace root, normal queue/provider/Ralph policy. Receipt → 202; malformed/mismatched → 400 (not admitted), foreign secret → 403, unavailable → 503 |
| POST | `/api/remote-delegations/receipt` | Owner-secret launch/follow-up/Ralph claim read, 16 KiB limit; repairs acceptance from exact durable domain evidence without executing; prepared Ralph journal alone is insufficient. No-store; missing, foreign-secret or legacy receipt → 404, invalid/unsupported kind → 400, storage → 503 |

## Sync

| Method | Path | Description |
|--------|------|-------------|
| GET | `/api/sync/status` | Sync status (`enabled`, `inProgress`, `lastSyncTime`, `lastError`) |
| POST | `/api/sync/trigger` | Force immediate notes sync |
