# coc-native

Rust capabilities for the CoC server, exposed to Node through N-API, plus a few helper binaries. Follow the [root guidance](../../AGENTS.md).

## Layout

| Path | Holds |
|------|-------|
| `rust/core/` | All capability logic (`coc-native-core`), one module per capability |
| `rust/napi/` | Thin N-API bindings, one file per capability |
| `rust/api/`, `rust/api-core/` | Rust types for the `coc.v1` protos; pure decision logic proved with Verus |
| `rust/base/` | Logging, errors, cancellation, retry |
| `rust/lsp/` | `coc-symbols-lsp`, the bundled symbol server |
| `rust/server/` | `coc-server`, the front process of the desktop server |
| `sdks/` | Submodules `auth-sdk`, `messaging-sdk`, `skiff`, and the separate addon that links them |
| `src/` | TypeScript wrappers and the loader |

## What Rust owns

- **Storage:** the process database, its schema and migrations, search and queue state.
- **Task queue:** scheduling state, order and history (`queue_state`), a task's moves between them with their bookkeeping, cancel relinking, admission rollback and the stats (`queue_state::tasks`), the queue executor's concurrency slots and cancel marks and the repository registry's keys (`forge_queue`). forge keeps the task objects (callers mutate running tasks by reference), the dispatch loop and the events. `rust/core/tests/fixtures/forge_queue_runtime/golden.json` pins the executor and registry, replayed end to end by forge's `queue-runtime-parity.test.ts`; `queue_taskstore/golden.json` pins the task bookkeeping, replayed end to end by forge's `task-queue-taskstore-parity.test.ts`.
- **Files:** repo listing, content search, symbol index, watching, notes files and sync planning, skill discovery and installs, task files and file previews, large pasted prompts moved to `paste-context` files and their stale-file cleanup.
- **Git and hosting:** Git reads and commands, GitHub and Azure DevOps clients and providers.
- **Agents:** turn state, stdio protocols for Copilot, Claude, Codex and ACP, transcripts, the tool bridge, warm-client bookkeeping. `agent_rules` holds the model, effort-tier, tool-inventory and Claude log rules shared by the providers in `packages/coc/src/agents`; its `golden.json` pins the TypeScript they replaced.
- **Copilot CLI sessions:** the list of `~/.copilot` sessions the CLI started and the import of one as a chat (`cli_sessions`, wrapper `src/cli-sessions.ts`). `~/.copilot` is only read. coc keeps the process store side in `server/copilot-cli-sessions/`. `rust/core/tests/fixtures/cli_sessions/golden.json` pins the TypeScript it replaced.
- **Message attachments:** size and type checks, data URL decoding, temp files and the text context added to the prompt (`attachments`, wrapper `src/attachments.ts`). File names come from the sender: path separators and `..` are replaced before a name reaches the disk. `rust/core/tests/fixtures/attachments/golden.json` pins the TypeScript it replaced.
- **Chat tools and chat layout:** `chat_tools` (`src/chat-tools.ts`) holds Quick Ask side notes (one JSON file per chat, prompts), prompt autocomplete (settings, prompt, reading the answer), the ids of a user's images, and the requests and verdicts of threads that resolve themselves. `store::chat_layout` (`src/chat-layout.ts`) holds chat folders, pinned and filed groups, and pin order; refusals throw `ChatLayoutError` with a 400 or 404 status. coc keeps the AI calls, caches, chat and pull request reads, and the workspace check. `fixtures/chat_tools/golden.json` pins the TypeScript this replaced (`tests/chat_tools.rs`).
- **Provider rules:** when a low quota pauses the queue, when a chat that hit a usage limit or was cut off by a restart continues, and which model settings may be saved (`provider_rules`, wrapper `src/provider-rules.ts`). coc's `server/agent-providers/` keeps the timers, wakeups, stores and provider calls; its `provider-rules-parity.test.ts` pins the answers of the TypeScript this replaced.
- **Messaging text:** Teams and WhatsApp answer, question and failure text (`rust/core/src/messaging/`). `markdown.rs` ports the `marked` 12 lexer exactly, quirks included, because sent parts are matched against their echoes; do not swap in another Markdown crate.
- **Messaging commands:** chat command replies, topic ranking, job notices and bot control identities (same module). Lists return styled segments; each bridge applies its own styling.
- **Messaging state:** the bridges' selections, bindings, request receipts, notice ledger, Teams connection history and waiting images (same module). Rust owns the file formats and checks; receipt and ledger rows stay JavaScript objects their callers change and save whole.
- **Teams answer relay:** its receipts, thread selections and found threads, what a finished request should post, and sending an answer part by part (`teams_receipts.rs`, `teams_delivery.rs`; wrapper `src/teams-relay.ts`), plus the Messages view's settings. Every change is on disk before it is in memory; an answer whose send can't be confirmed is `ambiguous` and never resent. coc keeps the queue, chat store and Teams sends.
- **Teams requests:** which Robot reactions and own `@coc` messages start work, the bounded chat history sent along, and the outcome or reply written back (`teams_reactions.rs`, `teams_own_commands.rs`, `teams_history.rs`; wrapper `src/teams-requests.ts`). Events and messages are untrusted: anything unexpected refuses the request. coc keeps the Teams reads and sends, the timeouts, and turning message HTML into text.
- **Platform:** terminals, process trees, Dev Tunnels, remote-server tunnel supervisors, sandbox rules, MCP sign-in stores, webview helpers.
- **Voice:** dictation text fixes and the learned-fix store, the AI pass's prompt and edit checks (the model call stays in `packages/coc/src/server/voice/dictation-ai-fixes.ts`), whisper.cpp model downloads and one-click install, the warm `whisper-server` pool, whisper-cli and Foundry Local transcription (`voice`). `rust/core/tests/fixtures/voice/golden.json` pins the TypeScript it replaced.
- **Shared rules:** config registry, model selection, cron, parsing. TypeScript types for these are generated.

## Rules

- `src/index.ts` has one `export * from './<module>';` line per wrapper module, sorted by path. Add yours at its sorted place; list names only to rename or to settle a name clash. The startup stub test in coc copies every export from the real binary, so a new capability needs no change there.
- A capability has one owner. Do not keep a TypeScript copy or fallback; missing exports fail visibly.
- To add one: a module in `rust/core/src`, a binding in `rust/napi/src` registered in `lib.rs`, a wrapper in `src/`, and tests for both sides. Keep Node types out of `core` except behind the `napi` feature.
- `src/native-bindings.ts` and `src/generated-*.ts` are generated and committed. CI fails on drift.
- Filesystem and network work runs off the Node thread and supports cancellation.
- Golden fixtures (`rust/core/tests/fixtures/**/golden.json`) pin behavior that callers depend on. Regenerate them only for a deliberate change.
- `rust/core/src/child_process.rs` is the only place that spawns and kills supervised children. Kills reach the whole process tree.
- `rust/core/src/remote_connectors/` is sans-IO: the SSH and Dev Tunnel connectors in `packages/coc/src/server/servers/` spawn, poll health and own timers, and apply the ordered effects the cores return. Their parity golden is the virtual-clock trace in `packages/coc/test/fixtures/remote-connectors/`.
- Bump `INDEX_SCHEMA_VERSION` when symbol extraction or its tables change.

### Git

- Reads use `gix`. Status, diffs, changes and network operations run the `git` binary so that hooks, credential helpers and SSH keep working.
- Layer environment variables on the inherited ones; never replace them. Network commands set `GIT_TERMINAL_PROMPT=0`.
- Paths stay relative to the repo.
- Commit decoration reads every ref and dominates the cost of a log page. Request it once per page.
- `forge_git/services.rs` (`WorkingTreeService`, `GitRangeService`) and `forge_git/local_patch.rs` (the local patch loaders) answer one `wt.*`, `range.*` or `patch.*` operation per crossing, with the lines they logged. Their golden is `tests/fixtures/forge_git_services`, recorded from the pre-port TypeScript.
- `git_file_history` (`src/git-file-history.ts`) is a file's history (`git log --follow`, paged by slicing from HEAD so renames stay tracked), its blame at HEAD (`git blame --porcelain`) and a rename commit's two-path patch, plus `resolveWorkingTreePath` and `toRepoRelative`, the path rules every per-file git read in coc shares. Paths follow Node's `path` for an explicit flavour (`NodePath`); git runs on `execGitAsync`'s route. A 400 rejects with `GitFileRequestError`, which coc's `git-read-ops.ts` turns into its `badRequest`. `rust/core/tests/fixtures/git_file_history/golden.json` pins the TypeScript it replaced: path cases in both flavours (win32 with a drive-letter cwd), parser cases, and scripted repositories with fixed dates (`tests/git_file_history.rs`, `test/git-file-history-boundary.test.ts`).

### Files

- Resolve paths inside the root and recheck them after following links. Deletion refuses the root and `.git`.
- Writes are atomic and check the caller's last known revision.

### Credentials

- Secrets stay in native memory or the OS store, and never appear in errors or logs.
- Each provider pins the selected account. No silent fallback and no import from another tool unless the caller asks.

### Process store

- `store::tool_output` stores each tool call's args and result once per turn. Every turn insert packs `tool_calls` and `timeline`, and every read that returns turn rows (sync rows, pooled JSON reads, history pages, truncation) resolves them. A new turn read must do the same. Values are compared and copied as raw JSON text, never re-encoded. `rust/core/tests/fixtures/tool_output/golden.json` pins the TypeScript it replaced.
- `store::domain` maps process, turn and workspace rows to and from forge's domain JSON (camelCase, forge's key order, absent values omitted, metadata envelope keys split out). `store::process_ops` builds on it for reads, inserts, updates, fork, reset and prompt-preview repair. Date fields carry the stored string; `NativeProcessStore` in `src/process-store.ts` turns them into `Date` objects with the old JavaScript rules. Keep the key order: callers and the dashboard compare JSON text. `rust/core/tests/fixtures/process_mapping/golden.json` pins the TypeScript it replaced; `scenarios.cjs` is shared with forge's `sqlite-process-store-golden.test.ts`.
- `store::queue_domain` and `store::task_group_domain` map queue and task-group rows to and from forge's domain objects, which cross as JSON. Reads copy JSON columns as raw text; an update re-encodes the merged `extra` exactly as `JSON.stringify` would. `rust/core/tests/fixtures/queue_domain/golden.json` pins the TypeScript they replaced, rows written included.
- `workspace_id` computes machine-scoped workspace IDs with this platform's `path.resolve` rules; `rust/core/tests/fixtures/workspace_id/golden.json` pins POSIX and Windows inputs.

### PR triggers

- `triggers` holds the decisions of coc's PR auto-repair triggers (`packages/coc/src/server/triggers`): the `ci-failure` evaluator, the CI infrastructure-failure classifier, the failed-job log excerpt and the texts around the repair prompts. `evaluate_ci_failure` is pure: it decides the tick, or asks for the failing jobs' logs or for infra-failed runs to be re-run; `evaluateCiFailure` in `src/triggers.ts` answers through the caller's callbacks and asks again. The next monitor event is an ordered patch (fields in the order the old TypeScript first set them), so `{ ...event, ...patch }` keeps the persisted key order. The PR checks read and the trigger manager stay in coc. `rust/core/tests/fixtures/triggers/golden.json` pins the TypeScript it replaced (`tests/triggers.rs`, `test/triggers-boundary.test.ts`).
- `triggers::fetch`, `triggers::pr_status` and `triggers::settled_wake` (`src/trigger-fetch.ts`) are the provider half of coc's `ci-log-fetcher` (list a failing run's latest jobs, download failed-job logs or their annotations, classify, cut the excerpt; re-run failed jobs: GitHub REST on `reqwest`, 30 s per request), the PR status fetcher's service plan and snapshot, and the pick and note of the wake-up a settled PR runs early. coc resolves tokens and credentials, keeps the agent-wake-up filter and logs the returned `debug` lines. Requests go out natively unless the caller passes `fetch`, which then answers them. A title cut inside a surrogate pair ends in U+FFFD, not a lone surrogate. `rust/core/tests/fixtures/trigger_fetch/golden.json` pins the TypeScript it replaced, requests in order included (`tests/trigger_fetch.rs` on a mock transport, `test/trigger-fetch-boundary.test.ts` on a mock `fetch`).
- `store::trigger` owns the `triggers` rows (`NativeTriggerStore`): it creates the table, adds the Sentinel to-do columns to older ones and enforces the 50-active-trigger limit. coc's `TriggerStore` serializes and parses the JSON columns.
- `triggers::lifecycle` and `triggers::create` hold the trigger manager's decisions (tick gates and route, PR writer admission and the conflict budget, receipt delivery states, completion, stale-request release, terminal stops, sibling rechecks, receipt ids), the PR watch status changes, the action executor's route and create-request validation, defaults and monitor reuse. Triggers cross as JSON; a state change is an ordered patch that `src/trigger-lifecycle.ts` assigns onto the caller's object, so the persisted key order is the one the old TypeScript wrote. Timers, store writes, events and provider calls stay in coc. The PR auto-repair ledger (`pr_auto_repair_armed`) is in `store::trigger`. `rust/core/tests/fixtures/trigger_lifecycle/golden.json` pins the TypeScript it replaced (`tests/trigger_lifecycle.rs`, `test/trigger-lifecycle-boundary.test.ts`); the same generator recorded whole manager ticks, replayed by coc's `test/server/triggers/trigger-manager-golden.test.ts`.

### Repos state

- `repos::pr_review_state` owns the pull request panel's review progress (`review-progress`) and "Recently opened" list (`recent-opened-prs`) in the shared `documents` table, their request-body validation and the storage-scope keys (origin id with PR-id keys, else the workspace id with `[repoId, pr]` keys). Bodies cross as `JSON.stringify` text; stored rows come back verbatim for the wrapper to `JSON.parse`. The wrapper (`src/repos.ts`) passes `Date.now()` in. `repos::git_info` builds coc's `RepoInfo` from a workspace: `rev-parse --short HEAD` and `remote get-url origin` on `execGitAsync`'s route (5 s each, `''` on failure), shared per root for 15 s from `nowMs`. `repos::rules` (`src/repo-rules.ts`) holds what the PR reads and repo file actions decide: cache lifetimes and stale serving, list pages, the status of a provider failure, merge refusals, the checks snapshot, a stored patch's source, replace-span checks and Explorer change folders; `rust/core/tests/fixtures/repo_rules/golden.json` pins it (`tests/repo_rules.rs`, `test/repo-rules-boundary.test.ts`). coc keeps the PR provider calls and caches, chat bindings and origin-scope resolution. `rust/core/tests/fixtures/repos/golden.json` pins the TypeScript stores it replaced (`tests/repos.rs`, `test/repos-boundary.test.ts`).

### Language servers

- `language_servers` owns the language-server definition model for `packages/coc/src/server/language-servers`: the built-in presets (`presets.json`), the definition schema with zod 4's messages, glob matching (JavaScript `RegExp` semantics over UTF-16), server selection, project-root walks, workspace search paths and the bounded detection scan.
- Definitions cross as JSON text and keep their key order; free-form values (`initializationOptions`, `settings`) pass through as raw JSON. Selection answers indexes so callers keep their own objects.
- `rust/core/tests/fixtures/language_servers/golden.json` pins the TypeScript it replaced; `tests/language_servers.rs` and `test/language-servers-boundary.test.ts` replay it.
- `language_servers::host` is the language-server host behind `/ws/language-server` (`LanguageServerHost` in `src/language-server-host.ts`). One thread owns every session, attachment and timer and takes messages in order: `host/bridge.rs` speaks the browser protocol, `host/manager.rs` finds, evicts and closes sessions, `host/session.rs` runs one process's lifecycle, `host/external.rs` holds the read capabilities for files outside the workspace and for Java library classes (`jdt:` URIs, whose text the session is asked for with `java/classFileContents`), and `host/watched_files.rs` watches the project roots on its own thread and reports the files a server registered for with `workspace/didChangeWatchedFiles`. Node keeps the sockets and supplies what only it knows (`HostFacts`: its own path, the home folder, packages resolved with `require.resolve`). Its event callback is weak, so the wrapper holds a timer while a call is pending. `config_store` reads and writes the workspace config file and builds the settings response; `install` runs one-click installs; `archive_install` downloads a server published as an archive, checked against its pinned SHA-256. coc's `test/server/language-servers/{host,ws-bridge,teardown}.test.ts` drive the host with real processes; `tests/language_server_install.rs` runs installs against fake package managers.
- `language_servers::connection` runs each server process on the shared `jsonrpc_stdio` connection with `Framing::Lsp`: request ids, per-request deadlines that pause while the server reports work, cancellation, and the exit, reported after the pending requests fail. `pull_diagnostics` asks servers that never push diagnostics (Roslyn) for them and reports the answers as `publishDiagnostics`; an adapter turns it on with `PreparedRuntime.pull_diagnostics`. `tests/lsp_connection.rs` drives `test/fixtures/lsp/scripted-server.cjs`.
- `language_servers::uri_mapping` maps `coc-file://` browser URIs to host `file://` URIs and back with Node's `path` and `url` rules for POSIX or Windows, and is the access check for inbound payloads. `rust/core/tests/fixtures/lsp_uri_mapping/golden.json` pins both flavours of the TypeScript it replaced; `tests/lsp_uri_mapping.rs` replays it.
- `language_servers::runtimes` holds the adapters' decisions: which executable, arguments, TypeScript library (`initializationOptions.tsserver.path`), Python interpreter (`settings.python.pythonPath`) and project root each built-in preset starts with, PATH and toolchain-folder discovery, and the one-click installer's commands and texts. Java and Terraform are downloads pinned by URL and SHA-256 (`runtimes/java.rs`, `runtimes/terraform.rs`), unpacked by `language_servers::archive_install`. Every filesystem or process probe goes through `RuntimeHost`: a probe the caller passes (`deps` in `src/language-server-runtimes.ts`) is asked of the caller, the rest run natively. Paths follow Node's `path` for the flavour the TypeScript used, so both flavours replay anywhere. `language_servers::config` and `external_sources` hold the workspace config file's rules and the external-source texts. `rust/core/tests/fixtures/language_server_runtimes/golden.json` pins the TypeScript they replaced, every probe in order included; `tests/language_server_runtimes.rs` and `test/language-server-runtimes-boundary.test.ts` replay it.
- `language_servers::{session_lifecycle, session_registry, client_requests, prime_document, file_identity}` hold the host's bookkeeping: a session's user-facing state as an ordered patch-applied object, the restart budget and its doubling backoff, failure texts with host paths and environment values scrubbed, `$/progress` and priming; the manager's session keys, configuration fingerprints, document owners, LRU eviction and limits (sessions are named by serial, so a late release never touches a newer session under the same key); the `workspace/configuration` answers and dynamic registrations; the priming search; and file identity, behind `IdentityFs` so both path flavours replay anywhere. `rust/core/tests/fixtures/language_server_sessions/golden.json` pins the TypeScript they replaced; `tests/language_server_sessions.rs` replays it.

### Connected accounts

- `accounts` (`src/account-rules.ts`) holds the rules around coc's connected accounts (`packages/coc/src/server/accounts`): what a change does to `accounts.json` (the whole file goes in and out, key order and unknown account fields kept), which remote a Git credential request is for, the `GIT_CONFIG_*` entries of the credential helper, what a GitHub token can do, and the identity, cluster and audience a Kusto sign-in may use. `providers::accounts` picks the account for a remote.
- No token crosses into `accounts`; a GitHub token's kind is read from its public prefix. A damaged account entry is an error, never skipped, so another account is never used in its place. The token store, sign-in flows, provider calls and Git headers stay in coc.
- `rust/core/tests/fixtures/accounts/golden.json` pins the TypeScript they replaced (`tests/accounts.rs`, `test/account-rules-boundary.test.ts`).

### LLM tool registry

- `llm_tool_registry` holds coc's user-toggleable LLM tool table (`registry.json`: names, settings labels and descriptions, default on/off, `scriptable`, `readOnly`, in display order), its feature groups and the off and approval list rules. Tables cross as JSON text and keep the old key order. The settings page's parameter summaries come from the live schemas in `llm_tools` (below).
- `rust/core/tests/fixtures/llm_tool_registry/golden.json` pins the TypeScript it replaced (`tests/llm_tool_registry.rs`, `test/llm-tool-registry-boundary.test.ts`).

### LLM tools

- `llm_tools` runs coc's chat tools: `definitions.json` holds each description and input schema (`definitions.rs` fills in the parts that depend on the turn), `run` dispatches a call by tool name, and dotted names (`decisions.answer`) are operations server code shares with a tool. Stores and services are `Host` operations with positional arguments, listed on the Rust handler and bound in `packages/coc/src/server/llm-tools` through `native-tool.ts`.
- `runLlmToolSync` runs a call to its end on the JavaScript thread, so a read-modify-write over synchronous stores stays atomic; `runLlmTool` may wait. A host error keeps its identity: unless the handler turns it into a result, the wrapper rethrows the original object.
- `ask_user` answers a plan (post a card, close questions, or nobody can answer) and the `askUser.*` operations decide everything about answers; coc keeps the in-memory map of held questions, the event stream and the process store.
- `rust/core/tests/fixtures/llm_tools/golden.json` records results and host calls of the TypeScript it replaced (`tests/llm_tools.rs`, `test/llm-tools-boundary.test.ts`).
- `sandboxes` runs what coc does around a sandbox by operation name (`src/sandboxes.ts`: `runSandboxOp`, `runSandboxOpSync`): the pull requests on its record, their AI text, plugin snapshots, forwarded uploads, saved paths, simulator cleanup, what a sandbox's worktrees hold and the snapshot that keeps it (`worktrees.rs`), when a sandbox is finished, what closing it would cut short and its chats' rows (`hosting.rs`, `chats.rs`), and thread run reports (`run_reports::Reporter` holds results between passes). Host operations work as in `llm_tools`; `src/native-host.ts` is the shared TypeScript side. `threads.*` (`project_threads/`) are the rules of project threads in sandboxes: starting, moving on, listing, and reporting back. They take a stored link as just read and answer the one to store, so coc keeps read, decision and write in one step. The fixtures in `rust/core/tests/fixtures/sandboxes/` record the TypeScript it replaced.

### Notes sync

- `notes_sync` holds the notes sync engine's decisions (`packages/coc/src/server/sync`): the mirror and union-merge planners, the reconcile and last-resolution markers in the mirror's `.git` (read collapses anything untrustworthy to `null`; write is `JSON.stringify(v, null, 2)` + newline through a temp file), the reconcile predicates, the tree reads, the merge write-back, the commit messages, the textual conflict merge, the AI prompt and answer checks, and every git command the mirror runs (`runSyncGit`, one operation per crossing, on `execGitAsync`'s route with 120 s and 10 MiB per command).
- `notes_sync::run` runs a whole sync in order (lock, mirror check, baseline, copy out, commit, pull, conflicts, push, copy back, or the first union merge) on a blocking worker. `runNotesSync` reads its steps: log lines, status changes, and prompts for the AI resolver. `files` does the mirror copy's I/O and `lock` the process lock.
- coc keeps the timer and its backoff, the status object, the logger and the AI call.
- `rust/core/tests/fixtures/sync_mirror/golden.json` and `sync_reconcile/golden.json` pin the planners and texts (the git cases replay a scripted runner); `sync_run/golden.json` holds whole syncs over real repositories (`tests/sync_run.rs`).

### Dreams

- `dreams` holds the non-AI half of coc's dream runs (`packages/coc/src/server/dreams`): the `dreams` documents collection (each workspace's `cards` and `runs` lists in the shared `documents` table) with every card and run transition, its validation and error texts (`DreamStore` in `src/dreams.ts`); the candidate prefilter and dedup fingerprint; the analyzer and critic prompts and the parsing of their answers; the conversation selection decisions; the idle check and the run and scheduler limits.
- Each store operation reads, changes and writes its list in one transaction on the writer connection; stored records keep their key order and unknown fields. Values cross as JSON; failures come back as envelopes the wrapper throws as the old errors (`DreamCandidatePrefilterError` with its reasons).
- coc keeps the AI steps, the queue enqueue, the process-store reads and the idle scheduler's timer. `rust/core/tests/fixtures/dreams/golden.json` pins the TypeScript it replaced (pinned clock and id suffixes per store operation); `tests/dreams.rs`, `test/dreams-boundary.test.ts` and coc's `dream-parity.test.ts` replay it.

### Executor prompts

- `executors` (`src/executor-prompts.ts`) holds the chat executors' prompt text from coc's `server/executors`: tagged blocks, the system message builder (default agent instructions, admin global prompt, `.github/coc` instructions read natively, tool guidance, note file) and the chat-turn message in its fixed block order, the ask-mode `<coc-chat-mode>` directive with its plan save guidance, its re-injection decision and stored-marker parsing, the first-turn disclosure mode, the selected-skills directive, a queued task's prompt, the reply text and the continuation mode.
- Each operation crosses as JSON by its old name. Turns cross slimmed to role, `displayOnly`, `chatModeContext`, compaction items and the timestamp; task payloads without their images. The read-only rules are a copy of coc's `READ_ONLY_SYSTEM_MESSAGE`; coc's `executors-prompt-builder.test.ts` keeps them equal.
- coc keeps the store writes (`persistChatModeContextOnUserTurn`), the mode-instruction load and the tool addons. `rust/core/tests/fixtures/executor_prompts/golden.json` pins the TypeScript it replaced (`tests/executor_prompts.rs`, `test/executor-prompts-boundary.test.ts`).

### Notes git

- `notes_git` is the git repository inside a workspace's managed notes folder (`notesGitRepo` in `src/notes-git.ts`): status, log, file history, diffs, revisions, init and deinit, commits (all or named files), restore, sync with an origin and reset from it, plus the request checks (paths inside the folder, 4–40 hex revisions, 404 for a missing revision, 409 when not initialized; refusals cross as `[notes-git:<code>]`). Git runs on `execGitAsync`'s route: 30 s per command, 120 s for `fetch`/`push`, no deadline for `clone`.
- coc's `notes-git-ops.ts` keeps the origin preference and pauses the auto-commit timer around sync, reset and deinit; the timer itself stays in coc.
- `rust/core/tests/fixtures/notes_git/golden.json` pins the TypeScript it replaced, recorded against real repositories with an isolated git config and fixed dates; `tests/notes_git.rs` and `test/notes-git-boundary.test.ts` replay it with the shared `replay-helpers.cjs` rules.

### Plugins

- `plugins` holds coc's plugin store logic (`packages/coc/src/server/plugins`): plugin folder and marketplace catalog reads (Claude Code, Copilot CLI, Codex, Agent Plugins 1.0), GitHub tarball extraction (gzip through `zlib-rs`), marketplace and install specs, source links and install paths, and `plugins/state.json` (read tolerantly, written as `JSON.stringify(state, null, 2)` through a temp file) with its installed-plugin records, enablement and update plans. Records and listings keep the TypeScript's key order; failures come back as envelopes `src/plugins.ts` throws as `PluginInputError` or `PluginNotFoundError`.
- coc's `PluginService` keeps the GitHub REST downloads, the per-process write queue and the folder moves. `rust/core/tests/fixtures/plugins/golden.json` pins the TypeScript it replaced (`tests/plugins.rs`, `test/plugins-boundary.test.ts`).

### Notes files

- `notes_files` (`src/notes-files.ts`) holds what a workspace's notes keep beside their text: comments files (where a note's `.comments.json` lives, who may annotate it, version 1 threads read as version 2), attachments (`.attachments` on the managed root, `.images` in repo folders; types, size caps, which paths may be read), note path normalization, and `search_scopes`, the I/O-free state behind coc's `NotesSearchService` (which roots have an index, evictions, and whether a watch event refreshes named files or everything). `store::note_chat` holds the `note_chat_bindings` rows. Refusals cross as `{ error, statusCode }` and the wrapper throws `NoteRequestError`.
- `notes_fs::sorted` puts the Notes tree in display order: folders first, names by the CLDR root collation (`repo_files::locale_compare`) whatever the server's language, `.order.json` names in front.
- coc keeps the watch subscriptions, index builds, logging, preferences lookups, the raw route and the AI side of comments.
- `rust/core/tests/fixtures/notes_files/golden.json` pins the TypeScript it replaced; `tests/notes_files.rs` replays it and `test/notes-files-boundary.test.ts` covers the wrapper.

### Notes roots and task roots

- `notes_roots` (`src/notes-roots.ts`) resolves a workspace's task roots (managed `<dataDir>/repos/<id>/tasks`, legacy `.vscode/tasks`, `tasks-settings.json` folders; existing ones canonical and deduplicated by a comparison key that is lowercased on Windows) and its Notes roots: the default managed root, protected task-derived collections with opaque `task:<sha256>` ids, and configured repo folders (`resolveNotesRoot` answers 400/403 refusals as values). `createNotesRootOps` serves list/add/remove over an injected `additionalNotesRoots` preference reader/writer; coc passes its preferences module.
- Every path rule takes an explicit Node `path` flavour (`NodePath`), and the file system sits behind `RootFs`, so Windows behaviour (drive letters, UNC, backslashes, case-insensitive keys) is replayed on any host. Wrapper functions take an optional `platform` for tests; production uses the host.
- `rust/core/tests/fixtures/notes_roots/golden.json` pins the TypeScript it replaced: path-only cases in both flavours, in-memory file system scenarios in both flavours (Rust only), and real temp-directory scenarios (`tests/notes_roots.rs` and `test/notes-roots-boundary.test.ts`). Regenerate with `generate-golden.cjs`, which runs the pre-port sources from git.

### Skills

- `skills` (`src/skills.ts`) reads skill folders. `lists` merges the ones a workspace's chats can use (member repos, repo, global, global extra, extra, OneDrive; the first folder with a name wins, then most recently used first). Folders are read at once and shared by lists built together; OneDrive is waited for at most 300 ms, then counts with the skills it last had. `mirror` copies bundled skills into Claude's commands or Codex's skills folder and touches only copies that carry CoC's marker.
- coc looks up the folders to read, caches each workspace's list and turns skills into API messages.
- `rust/core/tests/fixtures/{skills,skill_lists}/golden.json` pin the TypeScript they replaced (`tests/skills.rs`, `tests/skill_lists.rs`, `test/skills-boundary.test.ts`).

### Task files and file previews

- `task_files` (`src/task-files.ts`) serves a repo's task files. `TaskFiles` holds the tree over every task root (`forge_tasks::scan`), reads, writes with a last-known time, creates, renames, statuses, moves (across repos too), archiving, deletes and the task folder settings. `WorkspacePreviews` finds the file a chat link means (the repo, a project's member repos, sandbox checkouts) and reads its preview.
- A path is checked again after following links, and a caller may only name a root inside the repo, a trusted folder or a configured task folder. Refusals cross as `refused:<status>\n<message>` and the wrapper throws `TaskOpError`, `TaskConflictError` or `FilePreviewError`.
- coc keeps the workspace lookups, the tree cache and watcher, the raw file route and YAML: the scan hands over each task's frontmatter and the caller reads its status.
- `rust/core/tests/fixtures/task_files/golden.json` pins the TypeScript it replaced, files on disk included; `tests/task_files.rs` replays it and `test/task-files-boundary.test.ts` covers the wrapper.

### Crons and schedules

- `store::cron` and `store::schedule_run` own the `crons`, `wakeups` and `schedule_runs` rows; `schedules` owns the cron tick and lifecycle rules, repo schedule files (`on:` blocks, defaults, ids) and the machine-local `repo-schedule-overrides.json`. coc keeps the timers, the queue enqueue, events and the js-yaml parse: repo schedule documents cross as JSON text so key order survives. `src/schedules.ts` parses dates with `Date` rules before they cross. `rust/core/tests/fixtures/schedules/golden.json` pins the TypeScript it replaced.
- `js_yaml` is js-yaml 4's `dump` for JSON values, byte for byte (scalar styles, quoting of strings that would load as another type, folding by UTF-16 width). `schedules::yaml_store` writes coc's schedule YAML with it (user schedules, `.github/schedules/`, snapshot imports) with Node's `fs` error texts; `store::schedule_run` also exports and imports the storage snapshot's runs; `schedules::repo_event_diff` turns two polls into repo events and keeps the snapshot map in JavaScript key order. coc keeps the per-repo write queue, the js-yaml reads and the legacy `schedules.json` migration. `rust/core/tests/fixtures/schedule_store/golden.json` and `repo_event_diff/golden.json` pin the TypeScript they replaced (`tests/schedule_store.rs`, `tests/repo_event_diff.rs`, `test/schedule-store-boundary.test.ts`, and coc's `schedule-store-parity.test.ts`).
- `schedules::request` turns the automation API's create and update bodies into schedule fields (`parseScheduleCreateBody`, `parseScheduleUpdateBody`, `validateScheduleInput` in `src/schedule-requests.ts`); error texts are the API contract. Parsed keys cross as `[key, value]` pairs, `[key]` for a key set to `undefined`, which the wrapper restores because updates are spread over stored schedules. `schedules::repo_event_store` is the repo-event poller's `RepoEventStore` (cursors, receipts, skips, item chats in the shared `documents` table); the caller passes `now` to every write. `rust/core/tests/fixtures/schedule_requests/golden.json` pins the TypeScript they replaced (`tests/schedule_requests.rs`, `test/schedule-requests-boundary.test.ts`).

### Ralph loop

- `ralph` holds the Ralph loop's pure logic (`packages/coc/src/server/ralph`): the loop signal, `RALPH_NEEDS_INPUT` question-batch, final-check and submit result parsers, the stagnation classifier, the progress.md journal grammar and human-input sections, every Ralph prompt (iteration, final check, format repair, PR submit, ask-to-Ralph synthesis) the decisions after an iteration and after a final check, and the queue tasks (`tasks.rs`). coc keeps the AI calls, the queue and the timers.
- Decisions and parse results cross as JSON text in the old key order; a key the TypeScript set to `undefined` crosses as `{"$undefined":true}` and the wrapper restores it, because record patches are spread over stored records. `adapterContext` never crosses; the wrapper puts the caller's object back on every action. Agent JSON that serde rejects is reported with the host's own `JSON.parse` message through a callback.
- `rust/core/tests/fixtures/ralph/golden.json` pins the TypeScript it replaced (`tests/ralph.rs`, `test/ralph-boundary.test.ts`). The one known difference: a hint cut inside a surrogate pair drops the half pair instead of keeping a lone surrogate.
- `ralph::session_store` is the session store (`RalphSessionStore` in `src/ralph-session-store.ts`): `<dataDir>/repos/<workspaceId>/ralph-sessions/<sessionId>/` with `progress.md` (10 MB cap, cut to its last 500 KB), `context.md` and `session.json` (`JSON.stringify(record, null, 2)` through a temp file and a rename). Records stay ordered JSON trees, so unknown fields, key order and odd old files survive a rewrite, and each update follows the JavaScript it replaced (`{ ...rec }`, `+`, truthiness). One operation crosses per call, off the Node thread, holding a per-session lock; `updateSessionRecord` still runs the caller's mutator in JavaScript between a native read and write. It also owns the `session.json` update after an iteration (`recordIterationOutcome`). `rust/core/tests/fixtures/ralph_session_store/golden.json` pins the TypeScript it replaced, files on disk included (`tests/ralph_session_store.rs`, `test/ralph-session-store-boundary.test.ts`).
- `ralph::run` (`src/ralph-run.ts`) is what follows a finished iteration, final check or PR submit: record it, decide, and queue the next task or end the session. It runs on a blocking worker and hands its caller steps in order, waiting for the answer to each question (queue a task, publish, mark the process, ask for a repair, read HEAD); coc's `server/ralph/orchestrate.ts` answers them. Journal writes are best effort, but a session's outcome is saved before it is published, and a failed save rejects without publishing. `rust/core/tests/fixtures/ralph_run/golden.json` pins the TypeScript it replaced: every host call in order and the files on disk (`tests/ralph_run.rs`, `test/ralph-run-boundary.test.ts`).
- `ralph::grilling` is the interview state (`RalphGrillingStore` and the goal helpers in `src/ralph-grilling.ts`): `grilling.json` in the session folder, checked with the zod 4 schema the TypeScript used (unknown keys dropped, schema key order, zod's issue list as a `ZodError` message; a file `JSON.parse` rejects is re-parsed by the wrapper for the engine's `SyntaxError`), and the `## Goal` artifact at `<dataDir>/repos/<ws>/notes/Plans/<sessionId>.goal.md`, valid only while its sha256 revision matches. It also answers the session half of queue admission, the post-turn reconcile (returns a metadata patch the caller spreads), the chat-read projection and the delegated execution owner. coc's `server/ralph/grilling-ops.ts` keeps the locks, the process store, the session-record init and the payload. `rust/core/tests/fixtures/ralph_grilling/golden.json` pins the TypeScript it replaced, files on disk included (`tests/ralph_grilling.rs`, `test/ralph-grilling-boundary.test.ts`).

### Repo groups (projects)

- `repo_groups` holds the dashboard's projects (`src/repo-groups.ts`): the `group.json` file under `<dataDir>/repos/<groupId>/`, every change made to it, which project may write to a shared repo, and the saved project order (`project-order.json`). coc's `server/workspaces/repo-group-workspace.ts` re-exports it and turns a refused writer (`RepoGroupConflictError`) into its `APIError`.
- One synchronous operation crosses per call (`repoGroupRun`) as JSON and does its whole read, change and write. The workspace registry stays in JavaScript: operations that need it take a snapshot, and the wrapper registers or renames the workspace afterwards. `withRepoGroupMutation` serialises changes to one data dir around those steps; `mutateRepoGroup` still runs the caller's change in JavaScript between a native read and write.
- Reads tolerate junk and drop it. A saved repo URL with credentials is removed from the file on read.
- `rust/core/tests/fixtures/repo_groups/golden.json` pins the TypeScript it replaced, files on disk included (`tests/repo_groups.rs`, `test/repo-groups-boundary.test.ts`; both take their ops from it). Known differences: times are read as ISO 8601 only, and text cut inside a surrogate pair ends in U+FFFD.
- The project files beside it go through the same `repoGroupRun` call: `context.rs` (`src/project-context.ts`: folders and repos as one list, repos by URL, pins, clone plans), `project_access.rs` (`src/project-access.ts`: what the "add to project" card shows), `chat_context.rs` (`src/project-chat-context.ts`: the `<repo_group_context>` section and folder grants of project, member-repo and sandbox chats) and `remote_refs.rs` (`src/remote-repo-refs.ts`: `#repo@server` mentions). `extensions.rs` (`src/project-extensions.ts`) packs and keeps a sandbox's project skills and MCP servers; those two run on the blocking pool (`projectExtensionsRun`). coc keeps the `git clone` runs (`ProjectRepoClones`), sandbox record lookup and the decision to repeat the section.
- `context-golden.json` pins their TypeScript in the same format (`generate-context-golden.cjs`). Known difference: `vs-ssh.visualstudio.com` URLs name their Azure DevOps repo; the TypeScript refused them by mistake.

### Project activity

- `project_activity` holds what a project shows across its repos. Stateless decisions are ops of one `projectActivityRun(opJson)` call (`src/project-activity.ts`, `src/workspace-mcp.ts`): usage sums, group search quotas and ranking, notification texts and switches, which resolved threads to archive, the repo pickers' lists, and the MCP server merge.
- `feed.rs` (`src/project-chat-feed.ts`) is the aggregated chat list, one `NativeProjectChatFeed` per request. The caller adds each source (queue records, the store's `processHeadsJson` text, search hits) and gets back references to its own records. Pass the heads text through unparsed: a project can have thousands of chats.
- `chats.rs` (`ProjectChatsStore`) runs the SQL: moving idle chats between a repo and the project that owns it, message search, chat folders and pull request counts. A caller that caches `documents` rows must drop them after `reconcile`.
- `notifications.rs` (`ProjectChatWatcher`) remembers up to 5,000 chats and tells what changed. The first sight of a chat only sets the baseline.
- MCP configs hold secrets. They only pass through; never log an op or a fingerprint.
- `rust/core/tests/fixtures/project_activity/golden.json` pins the TypeScript it replaced (`tests/project_activity.rs`, `test/project-activity-boundary.test.ts`). coc keeps the store, queue and network reads, subscriptions and row building in `server/workspaces/`.

### Remote servers

- `remote_servers` holds what coc decides about the CoC servers a machine knows (`src/remote-servers.ts`): the saved list and its checks (`store.rs`, the `remote-servers` documents), this server's identity file and short host name (`identity.rs`), what is known about each connection (`runtime.rs`), one listing of local and remote repos with clone keys and admission answers (`directory.rs`), sandbox capacity (`capacity.rs`), and the agent actions (`actions.rs`, `sandboxes.rs`). coc's `server/servers/` keeps the network calls, connector processes, timers and the cached list. SSH and Dev Tunnel connection state is in `remote_connectors`.
- Stateless decisions are ops of one synchronous `remoteServersRun(opJson)` call. A refused request throws the message the agent or user reads. The wrapper turns the API's 64-bit fields into numbers.
- Listings, capacity rows and errors must never carry a path, URL, host or credential.
- After an uncertain admission (timeout, lost answer, server error) the message must tell the agent not to start the job again; only a client error proves nothing was admitted.
- Writes to the store bypass coc's `DocumentCollection`, so the caller runs `noteDocumentsWritten()` after each one.
- `rust/core/tests/fixtures/remote_servers/golden.json` pins the TypeScript it replaced (`tests/remote_servers.rs`, `test/remote-servers-boundary.test.ts`).

### Server browser and thread messages

- `server_browser` (`src/server-browser.ts`) finds the Chrome or Chromium to start, words why one stopped, and turns a viewer's input into its DevTools call. coc's `server/server-browser/` keeps the process, its pipes, the tabs and the viewers. Never suggest running Chromium without its sandbox.
- `peer_channel/routing.rs` (`dialablePeers`, `routeThreadMessage` in `src/peer-channel.ts`) decides which servers get a link and where a thread's message from another server may go. It is an access rule: post only into a project whose thread the sender hosts, or into a sandbox chat hosted for the sender, and refuse the rest.
- `rust/core/tests/fixtures/server_browser/golden.json` pins the TypeScript they replaced (`tests/server_browser.rs`, `test/server-browser-boundary.test.ts`).

### Live relays

- `live_relays` (`src/live-relays.ts`) decides both relays that ask one open dashboard window something over `/ws`: agent browser commands (`browser.rs`: windows, turns, navigation prompts, human takeover) and dashboard discovery (`dashboard.rs`). A Rust operation returns ordered effects; `LiveRelay` carries them out and owns the sockets, promises, time limits and abort signals. coc's `server/streaming/` classes add the live settings and the saved site approvals.
- A window's answer counts only from the window that was asked, and only when every field checks out (`browser_result.rs`). Unknown fields are refused, so a new result field needs adding there first.
- `rust/core/tests/fixtures/live_relays/golden.json` pins the TypeScript state machines they replaced (`tests/live_relays.rs`, coc's `test/server/streaming/live-relays-golden.test.ts`).

### Decisions

- `decisions` (`src/decisions.ts`) checks a decision request, words the prompt and reads the model's answer; coc's `server/decisions/` calls the model. Choices, scores, legends and confidence always come from code, never from the model's text.
- A request's state is untrusted: it is sent once, inside `<state>`, with `<` escaped. Keep it out of the rules part of the prompt.
- `rust/core/tests/fixtures/decisions/golden.json` pins the TypeScript they replaced (`tests/decisions.rs`, `test/decisions-boundary.test.ts`).

### Workspace folders

- `workspaces` holds the rest of coc's workspaces folder that is files and text: a project's shared `files/` folder (`project_files`, `src/project-files.ts`, with `createProjectFileOps`), the My Work notes and the virtual workspaces' folders (`my_work`, `src/my-work.ts`), and the repo folder picker, server file reads and repo discovery (`server_fs`, `src/server-folders.ts`). Which server paths may be read is still coc's to decide (`server/workspaces/server-fs.ts`).
- Operations cross as JSON and answer a value or `{kind, message, code?, status?}`, which `src/workspace-answer.ts` turns back into the error callers check. Project files are synchronous; My Work, the picker, reads and discovery run on the blocking pool.
- A My Work task id hashes the raw line text, so any edit changes it. `## Synced Aug 12` headings carry no year: the wrapper passes the local day.
- `rust/core/tests/fixtures/workspaces/golden.json` pins the TypeScript it replaced (`tests/workspaces.rs`, `test/workspaces-boundary.test.ts`).

### Data directory snapshots

- `storage_snapshot` owns the file side of coc's admin export, import and wipe (`packages/coc/src/server/storage/snapshot`): the data-dir layout (`<dataDir>/repos/<repoId>/<file>`, `<dataDir>/blobs/<taskId>.images.json`, the preserved `config.yaml` and `skills`), export payload validation, the queue and image blob domains (collect, replace and merge restore, written with `JSON.stringify(v, null, 2)` through `<file>.tmp` and a rename), and the wipe's file and directory deletions with Node's error texts. coc keeps the domain registry, the process-store and SQLite parts, preferences, schedules and canvas.
- Import payloads are arbitrary JSON, so values keep JavaScript semantics (`storage_snapshot::json`: UTF-16 strings with lone surrogates, own-property key order, truthiness, template-literal `String()`); the `TypeError`s the TypeScript let escape (a `null` entry, a non-string repo id on merge) are rethrown by the wrapper with the same text. Where the TypeScript reported `JSON.parse`'s message, the result carries the text and `src/storage-snapshot.ts` asks `JSON.parse` for it. Synchronous, like the `fs.*Sync` code it replaced.
- `rust/core/tests/fixtures/storage_snapshot/golden.json` pins the TypeScript it replaced, trees left behind included; `scenarios.cjs` builds the trees. `tests/storage_snapshot.rs` and `test/storage-snapshot-boundary.test.ts` replay it.
- `store::{documents, turn_performance, tool_inventory}` (wrapper `src/storage-stores.ts`) own coc's generic JSON records per workspace (`DocumentCollection`), the per-turn timings and each chat's latest tool inventory. `Documents::list_cached` answers from memory until something in this process writes the table through `Documents`; code that writes it with its own SQL must call `documents::note_written` (`noteDocumentsWritten`). A tool schema that is not plain JSON never crosses: the wrapper sends its position. `rust/core/tests/fixtures/storage_stores/golden.json` pins the TypeScript they replaced (`tests/storage_stores.rs`; coc's `test/server/storage` tests drive the wrapper).

### Preferences and comments

- `preferences/` owns the dashboard preference files: `<dataDir>/preferences.json` (`{ global }`) and `<dataDir>/repos/<workspaceId>/preferences.json`, their validation, the PATCH merges and the atomic `JSON.stringify(value, null, 2)` writes. It keeps Zod 4's rules from the TypeScript it replaced: a strict per-repo field that fails resets the whole object, keys follow schema order, a caught or blanked nested value keeps an `undefined` slot that clears the old value in a merge, string `.max()` counts code points, `.int()` means a safe integer.
- The tool lists come from coc's LLM tool registry as a `PreferencesToolPolicy`; coc's `preferences-handler.ts` binds them and fires `onRepoPreferencesChanged`. The wrapper builds file paths with `path.join`, as forge's `getRepoDataPath` does.
- `rust/core/tests/fixtures/preferences/golden.json` pins the TypeScript it replaced (`generate-golden.cjs` runs it from git); `tests/preferences.rs` and `test/preferences-boundary.test.ts` replay it.
- `comment_resolution.rs` renders the "Resolve with AI" prompts (one document, or code changes across files) from items coc's comment kinds build (`comments/items.rs` builds them). `tests/fixtures/comment_resolution/golden.json` pins the TypeScript renderers it replaced.
- `comments/` (wrapper `src/comments.ts`) is the rest of coc's `server/comments`: `ops.rs` applies the edits every comment kind shares (update, delete, replies, the Ask AI reply) to one target's list (`mutateComments`); `page.rs` + `page_store.rs` are web page comments (`kind=page`): request checks and bounds, the chat message, and `repos/<ws>/page-comments/<processId>.json` with screenshots beside it (`PageCommentStore`); `items.rs` turns task, diff and note comments into resolve items and builds the resolve chat's queue input, resolving attached files with `path.posix` or `path.win32` by platform. coc keeps the kind dispatch (`createCommentOps`), the Ask AI call, the page kind's chat send and the change listeners. Values cross as JSON text (`JsJson`, V8 key order and UTF-16 lengths). `tests/fixtures/comments/generate-golden.cjs` records golden.json from the pre-port TypeScript; `tests/comments.rs` and `test/comments-boundary.test.ts` replay it.
- `comments/stored.rs`, `relocate.rs` and `ask_ai.rs` (wrapper `src/stored-comments.ts`) were coc's `server/tasks/comments`: task file and diff comments, one `{ comments }` record per target in the `documents` table (`store::documents`), with request checks, counts, commit totals and what "Resolve with AI" sends (`StoredCommentStore`); moving a task comment to where its text went; and the Ask AI prompts of every comment kind (`buildCommentAskAIPrompt`). coc keeps the workspace lookup, the file read, the queue call and the change broadcast. `tests/fixtures/task_comments/` pins it (`tests/task_comments.rs`, `test/stored-comments-boundary.test.ts`).

### Canvas store

- `canvas` owns coc's canvas and artifact records (`CanvasRecordStore` in `src/canvas-store.ts`; coc's `server/canvas/canvas-store.ts` types it and logs its corruption reports): `repos/<ws>/artifacts/` for static types and `canvases/` for Kusto and extension runtimes, staged commits (snapshot, artifact, descriptor last), version pruning, comments, the legacy `canvases/` → `artifacts/` move, raw `extension` retirement and the `.locks/<id>.lock` directories shared with other processes. `edits` holds what a user may change: revision-checked saves (extension canvases read-only, images rename-only) and new comments. Also the id and canvas file path rules, Excalidraw scene completion and Kusto state parsing.
- Synchronous like its callers. Records cross as JSON text in the TypeScript's key order; `now` comes from the caller so fake timers still apply. coc keeps the mutation service, notifications, routes and the extension host.
- `rust/core/tests/fixtures/canvas_store/golden.json` pins the TypeScript it replaced (`tests/canvas_store.rs`, `test/canvas-store-boundary.test.ts`).

### Canvas extensions

- `canvas_extensions` owns the storage side of coc's canvas extensions (`src/canvas-extensions.ts`): session-state and generated-package paths (`<dataDir>/repos/<ws>/canvas-ext/{session-state,generated}/p-<hex(processId)>`, POSIX and Windows flavours), the session-owner scan, the extension folder scan and content hash, saved instance record checks and lookup (one instance of a canvas per chat), generated package staging (read roots with realpath containment, asset rules, size limits, `create_new` writes), `publication.json` reads and writes, and the `session.mcp.list` status mapping. The managed-path guard is the canvas store's (`canvas::fsx`).
- `canvas_extensions::host` (`src/canvas-extension-host.ts`) hosts one running extension: one thread per extension owns the Node child, the Copilot SDK's JSON-RPC, the deadlines and the pending work. `events` turns the conversation's process output into session events, `rpc` answers the read-only `session.*` methods, `script_tools` checks tool declarations, `files` serves `file://` pages on loopback. The extension and its SDK stay JavaScript. Whatever only coc's services know (the conversation, sending a message, running a tool) goes to Node as a `call` event and comes back through `answer`; Node reads the conversation before it hands over an output event that needs it, so events stay in order.
- `canvas_extensions::publication` changes a generated package and its saved records together: `CanvasPublication.begin` recovers the owner's packages, checks the `extension_canvas` arguments, stages the candidate and writes `pending.json`; coc then checks the syntax and opens the instances of `plan`; `commit` saves the records, then `publication.json`, then removes the journal; `rollback` restores the committed package. `reconcileCanvasPublications` finishes or undoes what a stopped server left and never starts extension code. Every caller holds the owner's operation queue.
- coc keeps the registry of running hosts, the SDK resolver hook, `node --check`, the owner operation queue (a promise chain), running the extension during a publication, view updates, repo-group root resolution and the MCP resolver. Ill-formed UTF-16 owner ids are rejected in the wrapper; a `publication.json` `JSON.parse` rejects is rethrown with V8's message.
- `rust/core/tests/fixtures/canvas_extensions/golden.json` pins the TypeScript it replaced (`tests/canvas_extensions.rs`, `test/canvas-extensions-boundary.test.ts`).

### Queue support

- `queue_support` owns the real logic that was left in coc's `server/queue` (`src/queue-support.ts`): the implement-plan PR-submit prompt, the `PR_SUBMIT_RESULT` block extraction (fence or first balanced `{...}`) and result checks, the plan reference, `resolveTaskPrompt` (plan and prompt file reads, joined prompt parts) and `ImageBlobStore.loadImages` (on a worker). `JSON.parse` of a result block stays in the wrapper so V8 words `Malformed JSON` and reads numbers; payload values cross as plain JSON. Paths are used verbatim (no joining), so POSIX and Windows paths behave alike.
- coc keeps the PR gate orchestration over the queue manager, the merge watcher timers, the SQLite queue persistence glue over queue events, the queue/executor bridge and the router.
- `rust/core/tests/fixtures/queue_support/golden.json` pins the TypeScript it replaced (`tests/queue_support.rs`, `test/queue-support-boundary.test.ts`).

### Rust front

### Terminal sessions

`terminal_sessions` owns the web terminal's bookkeeping: the session map, scrollback (~1 MiB, trimmed by whole chunks), tombstone eviction, restart carry-over and the files under `<dataDir>/repos/<workspaceId>/terminals/` (`<id>.json` in `JSON.stringify(meta, null, 2)` form, `<id>.log`). `TerminalSessionManager` in `src/terminal-sessions.ts` keeps the PTY handles, shell detection, debounce timers and callbacks, and passes `Date.now()` in. Its IO is synchronous, unlike the rest of the crate, because the shutdown flush must finish before exit. A destroyed or shutdown-flushed session ignores its PTY's later exit. `rust/core/tests/fixtures/terminal_sessions/golden.json` pins the pre-port TypeScript, replayed by `tests/terminal_sessions.rs` and `test/terminal-sessions-boundary.test.ts`.


`coc-server` owns the public port and proxies to the Node server on loopback. Node learns a client's real address only through `clientAddress(req)` in `packages/coc/src/server/front.ts`; use it for every locality check, never `req.socket.remoteAddress`. The desktop app uses the front; `coc serve` and Docker do not.

## Finding binaries

`COC_NATIVE_PATH` and similar overrides come first, then the local build, then `prebuilt/<triple>/`. Inside a packaged app, binaries load from `app.asar.unpacked`.

## Build and test

```bash
npm run build -w packages/coc-native          # TypeScript only
npm run build:native -w packages/coc-native   # addon, bindings and helpers
npm run test:run -w packages/coc-native
cargo test --manifest-path packages/coc-native/rust/Cargo.toml -p coc-native-core
```

Webview helpers need their own platform (Windows x64 for WebView2, macOS 14 for WKWebView) and a real host to test.
