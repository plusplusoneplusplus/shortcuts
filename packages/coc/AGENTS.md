# packages/coc

Follow [root instructions](../../AGENTS.md). Load [coc-knowledge](../../.github/skills/coc-knowledge/SKILL.md) and the matching reference before editing. Paths are package-relative. This file is the rule list. Module detail lives in those references.

## Where to read

| Domain | Read first |
|--------|------------|
| CLI, runtime, storage | [Server](../../.github/skills/coc-knowledge/references/server-architecture.md) |
| Settings | [Admin](../../.github/skills/coc-knowledge/references/admin-config.md) |
| Provider/session policy | [SDK wrapper](../../.github/skills/coc-knowledge/references/sdk-wrapper.md) |
| Processes | [Process store](../../.github/skills/coc-knowledge/references/process-store.md) |
| REST | [REST API](../../.github/skills/coc-knowledge/references/rest-api.md) |
| SSE/WebSockets | [Streaming](../../.github/skills/coc-knowledge/references/streaming-architecture.md) |
| Dashboard (`packages/coc-dashboard`) | [Dashboard rules](../coc-dashboard/AGENTS.md), [shell](../../.github/skills/coc-knowledge/references/spa/shell.md), [clones](../../.github/skills/coc-knowledge/references/spa/clone-routing.md) |
| Chat | [Conversation](../../.github/skills/coc-knowledge/references/spa/chat-conversation.md), [composer](../../.github/skills/coc-knowledge/references/spa/chat-composer.md) |
| Git, PRs, work items | [Git/PRs](../../.github/skills/coc-knowledge/references/spa/git-and-prs.md), [work items](../../.github/skills/coc-knowledge/references/spa/work-items.md) |
| Notes, canvas | [Notes](../../.github/skills/coc-knowledge/references/spa/notes.md), [canvas](../../.github/skills/coc-knowledge/references/spa/canvas.md) |
| Ralph | [Ralph](../../.github/skills/coc-knowledge/references/ralph.md) |
| Messaging | [Connector](../coc-connector/AGENTS.md), `src/server/messaging/` |
| Native I/O | [Native](../coc-native/AGENTS.md) |

## Scope

- Multiple workspaces and servers are required. Per-repo files use `getRepoDataPath(dataDir, workspaceId, filename)`. Do not add top-level per-repo storage.
- **Storage origin** and **execution workspace** are different. Work items, plans, PR-provider state, and review progress use `/api/origins/:originId/...`. `workspaceId` selects queue, filesystem, Git, and provider execution. Do not add repo-scoped origin aliases.
- Mutate work items through REST and `work-item-commands.ts`. Invalidate and broadcast both scopes.
- Workspace REST, SSE, and WebSockets use `getCocClientForWorkspace`, `useCocClient(ref)`, or the clone-routed helpers. Unresolved remote selections never fall through locally. Admin uses `useAdminServer()`, never `getSpaCocClient()`.
- Discard superseded reads, including ignored aborts. A read error is not a message retry. Sidebar queue snapshots do not replace history reads.
- Page-origin repo rows use identity observed through that client's health read. A registry alias or URL is not an owner.
- Remote create and post go to the destination's own API. Output never carries paths, URLs, or credentials. Admission errors expose `dispatchState`: `not-started`, `rejected`, or `uncertain`. Timeouts, HTTP 408/5xx, and lost replies stay uncertain and forbid blind resubmit.
- Remote delegation is sender-only. The destination never calls the origin. `originServerIdentity` is a label, not authority. The first claim binds a SHA-256 of the origin's per-request secret. Secrets travel only in POST bodies. The destination hashes the execution envelope before any await.
- `search_conversations` and `send_to_conversation` keep durable server identity, connection alias, and raw workspace id apart. Dashboard source requires an exact `target`. Relay failure never falls back to the local store.
- Implement plans on the source. Execute and own PR gates on the target.

## Runtime

- One `server-identity.json` UUID per data dir. Unreadable identity fails startup. Do not replace it with an alias or URL.
- Production processes use native `SqliteProcessStore`. `store.backend: file` is a test fixture. Native failure fails startup. No JavaScript persistence fallback.
- Fresh session objects per turn. Never cache sessions or add `sendFollowUp`. Only supported provider client processes may stay warm, keyed by `processId`. Resume the active provider only. Never pass session ids across providers. Stopped chats require `resumeSessionId` and `strictSessionResume`. Failed resume is non-resumable.
- Model order: task, then repo mode default, then repo default, then provider. Explicit `reasoningEffort: false` wins.
- Delivery buffers with `appendPendingMessage`. Draining owns deferred turns. `resolveFollowUpMode` keeps the chat mode when mode is omitted. Never default a follow-up to `'ask'`.
- Queue restore stays stopped until wiring and listen finish. Do not substitute a delay.
- Declare every config setting once in `CONFIG_SPEC` (`packages/coc-client/src/config/config-spec.ts`, shared with the dashboard); types, defaults, schema and the admin registry are derived. Do not hand-write them elsewhere. Browser controls use `ui.tab: 'browser'`. Other UI-only controls use `appearance`.
- New experimental flags default off and gate server, tools, and UI together.
- Late-bound capabilities belong only in `executor-runtime-contracts.ts`. The queue bridge extends the runtime once.
- New server background timers register jobs on the shared `BackgroundScheduler` (`src/server/schedule/background-scheduler.ts`, ids `<family>:<id>`) instead of their own `setTimeout`/`setInterval` loops. Connection-scoped timers (heartbeats, terminals) stay local.
- Use `src/server/cache/`. Do not add TTL maps. SPA Git and queue readers share `api/workspaceReads.ts`. Repo preferences share `api/repoPreferences.ts` (30s, invalidated on mutation).
- Admitted chat images stay at their per-turn paths after success, error, or cancellation. Rejected and non-image cleanup still runs. WSL image-capable SDKs consume host-readable uploads with distro ownership checks; do not stage copies in repo roots. Remote image forwarding is unsupported, except project sandbox threads: their first message carries this server's `coc-attach-*` uploads it names by path as wire attachments (`sandboxes/forward-attachments.ts`).
- Auto-compact is opt-in per chat, server-side, absolute token threshold, default off at 700k. It never rescales from the model limit and adds no deadline to a running compaction.
- `copilot.transformTransport` is installation-wide and restart-required. Direct requests use the Copilot CLI account. Never persist that token in admin config. System One, the shared decision backend, and titles use `gpt-6-luna`.

## Sentinel

Sentinel is retired and its code is being deleted. `normalizeChatMode('sentinel')` returns `ask`, so no chat runs as Sentinel, and every Sentinel background service is off. Don't add Sentinel features.

Coda, Refrains, Overtures (Sentinel wake rules) and PR outcome reviews are deleted; their SQLite tables and stored trigger rows stay untouched and inert. REST, SQL, tools, and flags keep the wire words.

- Sentinel chats are dispatchers. Coding tasks stay pending until implementation meets the completion condition. Design-only and interview-only requests finish at an artifact. Ask mode does not redefine that.
- `send_to_conversation` create from a Sentinel defaults to `autopilot` and prefers `provider: "auto"` unless the user names a provider. Disabled Auto uses the parent's concrete provider after target validation. No silent substitution.
- The ledger is bookkeeping. Every read and write proves the parent Sentinel owner. Emits happen after the SQLite commit. Tools and REST share `SentinelTodoService`. Ledger edits never start, retry, or cancel jobs.
- Item type is immutable (`normal` or `manual`). No hard delete. Manual items never authorize execution, delegation, or job links. Completion never marks Done. Only an explicit verdict does.
- Creates that omit `categoryId` may auto-pick. Explicit `categoryId` or `null` never re-picks. A user move wins the CAS.
- Dependencies are conjunctive, cycle-free, and same-ledger. Readiness never launches work. Re-check under the writer before dispatch. Artifact acceptance and dependency authoring grant no execution permission.
- Remote links need verified destination and request identity. Untracked remote links stay `unavailable`.
- Delegated jobs belong to the parent workspace. The first terminal result wins. Child output cannot change routing. Record the relationship before queue execution.
- Result reviews use `ProcessMessageDeliveryService.deliverOnce` with a stable receipt. Never steer. Stopped parents are rejected. Cancellation notices are display-only and do not resume a stopped parent.

## Chat and tools

- The shared system-message builder prepends default autonomy instructions for every provider; keep them identical across chat modes and follow-ups.
- Shell output readers use only the captured tool result from the displayed owner. Keep inline/hover previews bounded; page large text with yielding preparation and explicit viewer-limit, missing-output and upstream-completeness notices. Never rerun commands or follow output paths to recover text.
- Accepted steering messages split visible sections, not logical assistant turns. The owning executor persists correlated dispatch-time timeline boundaries; retain provider attribution and tool lifecycle ownership. Failed or queued sends do not create boundaries.
- Tools stay mode-invariant. Gate behavior at call time. Unattended scripts omit questions and deny approval-gated tools before prompts or stored approvals. Approval defaults off, including nested `mcp_call`.
- Every tool-free background ask (comment AI, commit messages, side-notes, workflow and schedule-instruction drafting, work item drafts) goes through `invokeOneShotAI` in `core/one-shot-ai.ts`: permissions denied, no MCP. A bare prompt uses the Copilot `transform`; attachments, a system message, a working directory or an `aiService` run a one-turn session on that service. Don't hand-roll `createCLIAIInvoker` or `sendMessage` for these; agentic work with tools (task generation, discovery, workflow execution) stays outside it.
- Comment REST routes live once in `server/comments/comment-routes.ts` (`/api/workspaces/:ws/comments?kind=&key=`). A comment kind plugs in a `CommentKindHandler` (read and write a target's comment list, create, Ask AI prompt, resolve, counts, change broadcast); today `file` (task files, `createTaskCommentKind`), `diff` (`createDiffCommentKind`) `note` (`createNoteCommentKind`, sidecar storage, `root` query) and `artifact` (`createArtifactCommentKind`, the record's `comments.json`, atomic `update` under the record lock). Don't add per-kind comment routes or client methods; the client is `client.comments`.
- Resolve with AI for every comment kind (task, note, diff, work item plan and commit) goes through `server/comments/comment-resolution.ts`: adapters turn records into `ResolveCommentItem`s, `buildDocumentResolvePrompt` or `buildDiffResolvePrompt` writes the prompt, and `enqueueCommentResolution` starts the chat with the `resolve-comments` tool. Don't add per-kind prompt builders.
- Copilot decisions have a two-minute deadline. Repair malformed decision text only when `allowOutputRepair` is not false. Transport and usage failures do not trigger another inference. Direct transforms never fall back to the SDK.
- Group writable and read-only roots are canonicalized and passed every turn. Overlap is rejected. `features.repoGroupExclusiveWriter` defaults off. Omitted new defaults do not reassign an explicit writer.
- Notes root authority is `notes-root-resolver.ts`. Task roots are opaque and do not count against the user-root limit. Protect the managed `Plans` root. Keep every Tiptap package on one exact version, hoisted once at the root. Generic editor code belongs in `packages/tiptap-kit` (framework-free extensions, Markdown codec), `packages/tiptap-react` (React editor shell, toolbar, TOC panel, node views) or `packages/tiptap-embeds` (YouTube, map, PDF and paper-link embeds), with no CoC imports; CoC-specific editor code stays in `features/notes/editor/`.
- Generic Monaco code (environment setup, worker list, TLA+/Lean, file-language map, focused selection, the `CodeEditor` shell) belongs in `packages/monaco-kit` with no CoC imports. `shared/file-viewer/MonacoFileEditor.tsx` wraps `CodeEditor` with the dashboard theme, `LANGUAGE_MARKER_OWNER`, and the chat selection pill; the language-server bridge, shadow languages, diff, and blame stay in CoC.
- Canvas mutations use revision-checked `queue.runExclusive`. The file sandbox checks encoded and decoded shape, containment, and realpath. No file-write endpoint can escape the canvas.
- Artifact records (`ARTIFACT_CANVAS_TYPES`: markdown, code, excalidraw, html, image) are stored under `repos/<ws>/artifacts/`; Kusto and extension records stay under `canvases/`. Address records by id through `CanvasStore`, which finds the root and moves legacy static records out of `canvases/`; never join either path yourself. `/artifacts` routes reuse the canvas record routes (`canvas-routes.ts` `RECORD_SCOPES`). Image records store base64 content plus `mimeType`. Anything serving artifact HTML or SVG as a document must send `ACTIVE_ARTIFACT_CSP` (`server/artifacts/artifact-raw.ts`): sandboxed scripts, no network.
- `canvasExtensions.enabled` is live and default off. Installed extensions share a conversation workspace; generated packages use durable per-package namespaces. Publication copies bounded authorized staged source, runs Node, and uses the existing host/desktop guest. Generated source is owner-scoped and machine-local; permanent deletion removes source, records and state. Idle TTL defaults to 600000 ms. `session.send` and `session.sendAndWait` queue and never steer; live runtimes receive the conversation's Copilot `session.event` stream and answer the read-only `session.*` RPC methods; turn contexts start the conversation's extensions so their `joinSession` tools join the turn (never overriding existing tool names), and composer `/name` commands run without a model turn. Hooks are observational. The conformance test keeps all of this in line with the Copilot CLI. The extension tool catalog contains live executable owner tools before provider capture; discovery and execution use one API with internal transport adapters. Preserve read-only/scriptability restrictions, exact-owner isolation, live policy checks, complete results and request cleanup. Never parse names to grant access or expose config/credentials. See [extension tools](../../.github/skills/coc-knowledge/references/spa/canvas.md#extension-tools). Disable and shutdown clear the declaration cache.
- Installed-canvas Reload (tool or desktop) retires only its workspace/conversation/extension runtime regardless of hash, then reopens saved open instances/input. Reload-only markers replace affected guests or show errors; normal opens preserve markers. Both channels carry `refreshOnly` to retain tab selection. Cancellation and owner revocation block late writes.
- PR creation goes through `create-pull-request-service.ts`. Group chats select a writable member by exact `repositoryWorkspaceId`; multiple members require explicit selection. Git execution and binding origin use that member; the chat remains the owner. `gh` and `az` are the only CLIs that runner starts. Fetch and push use 600s and `GIT_TERMINAL_PROMPT=0`. Commit-mode conflicts abort. The active checkout never moves. Worktree execution does not force-delete branches.
- Patch reads share `withPatchRequest`. Abort or an unfinished response close cancels that read. A normal GET-body close does not. Abandoned reads cannot publish caches or start fallback work.
- Browser control is live and default off. Screenshots stay machine-local under `getRepoDataPath(..., 'browser-screenshots')` and are wiped, not exported. Frame refs are transient. `backgroundEnabled` pauses the 60s timer only while its Switch-back notice waits.
- Rich paste needs owning-server `browserControl.richPasteEnabled` (default on) and desktop `richPasteSupported`. Results acknowledge delivery, not editor persistence, and never echo the payload.
- Reviewed browser demos carry `browserDemo: { inputAllowed: false }` through admission. The relay rejects input, navigation, evaluation, and takeover before desktop dispatch. Keep the marker out of conversation metadata.
- Annotation chips, pin identity, and PNG bounds are owner-scoped. Page metadata stays out of command parsing. Over-limit sends retain the composer. Uncertain sends are not replayed. See [browser-demos.md](../../.github/skills/coc-knowledge/references/browser-demos.md) and [coc-desktop](../coc-desktop/AGENTS.md).
- Kusto auth is native Microsoft, Azure CLI, demand renewal. Empty `kusto.azureCli` selects active-account mode. Partial identity settings fail. Do not fall back or replay a query after `AuthError`.
- ADO uses the shared Forge native provider. Resolve identity from the current token and organization, not from Microsoft account ids. No bearer-token disk cache.
- Connected accounts (`src/server/accounts/`): several GitHub and Azure DevOps accounts per host. `accounts.json` holds metadata, defaults, owner/org rules and repo/project bindings; GitHub tokens live in `accounts-secrets.json` (mode 0600) and never leave the server; ADO tokens stay in the Azure CLI cache. GitHub sign-in is CoC's own OAuth device flow over REST (never the gh CLI; client id `COC_GITHUB_CLIENT_ID`). Provider callers get credentials from `AccountsService.credentialsFor({ remoteUrl, repoId, projectId })`: empty when nothing is configured for the host (keep the old providers.json / active-az behavior), `AccountNotSignedInError` when the chosen login is not here (report it, never substitute another account).
- Plugins (`src/server/plugins/`, `plugins.enabled`, default off): CoC's own store under `<dataDir>/plugins/` for Claude and Copilot plugins (Claude, Copilot legacy and Agent Plugins 1.0 formats; Codex-only plugins are listed as unsupported). GitHub marketplaces and plugin repos are fetched over REST as tarballs pinned to a commit, with the token `credentialsFor` picks for that repo (anonymous when nothing is configured); never git, gh or the CLIs' own plugin commands, and nothing is written into `~/.claude`, `~/.copilot` or `~/.codex`. Installs are on for every chat; enablement resolves chat > project > global. Auto-update never applies a version that adds hooks, MCP or LSP servers, or `bin/`. Local folders load in place and are never deleted. With the flag on, every Claude and Copilot chat turn (first turn and follow-up) sends `pluginDirectories` = the enabled CoC plugins (project = the chat's workspace id, chat = its process id; `[]` on a store error or a review-only turn), so natively installed CLI plugins stay off; Codex and other providers get no field.

## Filesystem and search

- Whole-repo listing and content search require Rust `RepoFiles`. One handle per workspace. Dispose it on root change, removal, or shutdown. Health reports `nativeFileIndex` and `nativeContentSearch` from that same capability.
- Explorer deletion uses native `deleteEntry`, a physical workspace, and live default-on `features.explorerDelete`. Refresh indexes after any mutation. Never report success on failure. See `coc-dashboard/src/react/features/repo-detail/AGENTS.md`.
- Workspace watches share `NativeWatchService`: one OS watch per real root. Workflow watchers share the workspace `.vscode` root and do not watch the repository root recursively The repository root is watched recursively only on demand, by `ExplorerWatcher` while a socket watches its Explorer.
- Quick Open uses the server index for the current root and `showIgnored` variant. Payload caps do not cap candidates. The fuzzy reference is `test/support/fuzzy-file-score.ts`.
- Register persisted families in `src/server/storage/snapshot/` and pass `test/server/snapshot-domain-contract.test.ts`.
- New per-workspace JSON-record stores use `DocumentCollection` (`src/server/storage/document-collection.ts`, the shared `documents` table) rather than their own JSON files. Task and diff comments are stored this way (`BaseCommentsManager`, built with `store.getDatabase()`); note comments stay in their `.comments.json` sidecar for git sync.

## Messaging and secrets

- Separate normal messaging from container relays. Config is global. WhatsApp config/auth use `messaging/whatsapp/native/config.json` and `messaging/whatsapp/native/auth/`; startup defaults off with fresh group setup when native config is absent. Repair clears only native auth. WhatsApp routing uses `messaging/whatsapp/native/state.json` and workspace-scoped `whatsapp-native-bindings.json`; preserve inactive Baileys files without importing them. Job notices use `messaging-job-notices-native.json` per workspace, importing only Teams receipts once from the untouched mixed archive. Suppress own messages and history replay.
- Teams channel roots and replies bind the one Sentinel for that account, team, and channel. Missing owners fail closed. The fixed Teams grammar rejects repo, topic, and chat-id selection.
- Command grammar is `coc-connector/src/shared/commands.ts`. Unknown commands return help, never the AI. `git status` and `list todos` are read-only, do not change selection, and do not invoke AI.
- Plain WhatsApp text with no selected repo uses the Global workspace. `select repo` clears the topic. New chats run as `ask`. In a project (repo group), plain Teams/WhatsApp text with no chosen chat goes to the project's orchestrator (`messaging/project-orchestrator.ts`); the first such chat claims the role. Mode-prefixed text starts an ordinary chat. Do not hard-code a mode at enqueue. When the target is a Sentinel, `/ask`, `/autopilot`, and `/ralph` hand off a separate job and leave selection unchanged.
- Image batches: five images, 10 MB decoded, 30s, all-or-nothing. Captionless retention: five images, 30 minutes, 256 contexts. Restart requires resend. Failed queue admission deletes prepared files.
- `ask_user` from a messaging origin relays one question at a time. Approvals stay on the dashboard. Drafts cap at 32 KiB. Only exact `skip` skips.
- Normal Teams messaging uses Graph discovery/provisioning and `mode: channel` with messaging-owned native OAuth (`tenantId`, optional `clientId`); it never initializes MCP or borrows its credentials. Saved target IDs are validated before reuse. IC3 and Trouter retain separate account-pinned credentials.
- Teams MCP production auth is the connector's `TeamsOAuthCredential`. No Copilot-cache import. Generic MCP OAuth stays opt-in and does not cover native Teams resources. Settings discovery uses the installation provider's credentials without starting sign-in; absent token files do not establish auth failure. Only typed terminal rejections below HTTP 500 invalidate cache entries.
- IC3 needs an explicit `amer`, `emea`, or `apac`. Missing region fails before credentials or network. Never guess, fail over, or replay a write. Capture chat kind and thread root before enqueue. Do not infer kind from ids.
- Outbound compliance is server-wide, default off, and fail-closed. One decision, no output repair, no recheck on transport retry. Blocked text is not marked delivered and has no fallback send.
- Desktop Sentinel mirror is default off. Stage dashboard submits before canonical admission. The ledger and Baileys archives are machine-local in `processes.db`, excluded from export, and cleared by wipe. A one-time atomic migration archives SQLite WhatsApp rows; its marker survives wipe and restart. JSON mirror archives import only Teams rows; WhatsApp rows stay inactive. At most four destinations run. Disabled workers do no reads. Native WhatsApp mirror retries require explicit permission and definite delivery evidence; quarantine permanent and unknown outcomes. Never read SDK paths, paste references, or another server's files. See [server architecture](../../.github/skills/coc-knowledge/references/server-architecture.md#desktop-sentinel-mirror).
- MCP status and history expose allowlisted fields only. Never tokens, `env`, headers, full arguments, or provider bodies.

## Build

- Root `npm run build` builds workspaces. `npm run build -w packages/coc` runs this package and builds `coc-dashboard` first. Node.js ≥ 24. Keep scripts cross-platform.
- `npm run test:run -w packages/coc -- test/server/<test>.test.ts`. `test:run` is non-watch. `test` is watch mode.
- Playwright workers default to `min(4, cores)` via `test/e2e/playwright-workers.ts`. Check memory before raising `--workers`.
- Docker changes keep `test/docker/` green: loopback bind, no published CoC port, `COC_BUILD_COMMIT` without `.git`.
