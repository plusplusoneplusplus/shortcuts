# LLM Tools

AI tool factories injected into chat executor sessions. Each factory creates fresh
tools per invocation; conversation-level tool data is explicitly owner-qualified. All tools use
`defineTool()` and the `Tool` type imported from coc's agent providers (`packages/coc/src/agents`; the `Tool` contract types live in forge)
(the provider-neutral contract owner).

## Tool Registry

`llm-tool-registry.ts` owns `LLM_TOOL_REGISTRY`, the list of user-toggleable tools. Each entry
has `name`, `label`, `description`, `enabledByDefault`, and optional `scriptable` (default true;
false for `ask_user`, `suggest_follow_ups`, `react`, `update_checklist`, `create_pull_request`, `send_message`, `cancel_thread`,
`browser`, `pad_set`). Exports: `DEFAULT_DISABLED_LLM_TOOLS`, `getEffectiveDefaultDisabledTools()`,
`filterDisabledLlmTools()`, `isScriptableLlmTool()` (unregistered tools are never scriptable).
The folder has no barrel `index.ts`; import each tool module directly.

### Gating

`getEffectiveLlmToolRegistry` filters feature-owned tools from workspace settings when
its corresponding flag is off: `cronEnabled` for `scheduleWakeup`, `canvasEnabled`
for `CANVAS_LLM_TOOL_NAMES`, `canvasExtensionsEnabled` for
`CANVAS_EXTENSION_LLM_TOOL_NAMES`, `kustoEnabled` for `KUSTO_LLM_TOOL_NAMES`,
`llmToolSystemOneEnabled` for `system_one`, `browserControlEnabled` for `browser`,
`toolScriptingEnabled` for `run_tool_script` and `mcp_call`, `queryPullRequestToolEnabled` for
`query_pull_request`, and `chatPadEnabled` for `pad_set`. Installed-extension tools have their own default-off gate,
independent of `canvas.enabled`. Route composition reads `canvasExtensions.enabled`
from live runtime config (or resolved startup config); both GET and PUT tool settings
include structural parameter summaries without discovery or process startup.

`getEffectiveDefaultDisabledTools()` disables `tavily_web_search` by default, independently of UI layout mode.

### Per-repo overrides

`PerRepoPreferences.disabledLlmTools` overrides defaults explicitly (empty array = enable all),
via `GET/PUT /api/workspaces/:id/llm-tools-config`. Responses also carry
`conversationRetrievalAvailable`, true only when the active `ProcessStore` supports
`searchConversations`; the SPA pairs it with the `get_conversation` toggle to decide whether
session-context attachments can be dropped into composers. Names in `REMOVED_LLM_TOOL_NAMES`
(`create_bug`, `get_work_item`, `create_update_work_item`) are filtered out of config responses
and out of preferences when those are rewritten. Work items are managed exclusively through
`WorkItemService` (over the `work-items/work-item-*-ops.ts` functions) and the dashboard; the shared `work-items/work-item-commands.ts` service
owns hierarchy validation, provider sync, cache invalidation, and broadcasts for that path.

## Tool Factories

| File | Tool Name | Description |
|------|-----------|-------------|
| `add-diff-comment-tool.ts` | `add_diff_comment` | Anchored review comments on commit diff lines. Pre-binds workspace/commit context. Persists via `DiffCommentsManager`, broadcasts via WebSocket. |
| `ask-user-tool.ts` | `ask_user` | Structured questions (select, multi-select, yes/no, confirm, text, textarea). Non-blocking: the handler persists the batch on `AIProcess.pendingAskUser` already `detached`, emits the SSE event, and returns `{ status: 'posted', batchId, questionIds, guidance }`, so the turn keeps working or ends. Several posted batches can be open at once (the card shows the oldest). Answering a batch goes through `CLITaskExecutor.answerAskUserQuestions` → durable `pendingAskUserAnswer` (merged when several land before the resume runs) → one queued ask_user-resume chat task that wakes the chat with a `<coc-ask-user-resume>` user message; skipping a posted batch just clears it. A question the user answers by typing in the composer instead of on the card is closed by the model: every message that reaches the model while posted questions are open — each follow-up turn, and a message steered into a running turn that offers `ask_user` (`InteractiveAskUserHandles.offersAskUser`, read by `CLITaskExecutor.steerProcess`) — is prefixed with a `<coc-open-questions>` block (ids + text; outgoing message only, never stored) that asks the model to close any question the conversation already answered (this message or an earlier one), and the model calls `ask_user` with only `close: [{ questionId, answer? }]` (`llm-tools/ask-user-close.ts`, wired as `closeQuestions` in `buildAskUserWiring`), which drops those questions from `pendingAskUser` with no resume turn and returns `{ status: 'closed', closed, notFound }`; the transcript renders it as an "Answered in chat" card. Nothing is closed automatically. Only a batch containing `sensitive-input` (and approval prompts) still blocks on the turn's in-memory pending map. Select/multi-select questions take an optional `recommended` option index (bad indexes are a tool error); `normalizeRecommendedOption` also turns a single "(recommended)" / "[recommended]" / trailing "— recommended" label marker into that index and strips markers from labels, so the persisted payload carries `recommended` (dashboard badge, RPC `Question.recommended`, "(recommended)" in relayed text) and no label carries the word. `textarea` accepts an optional string draft, rejects options, and caps defaults/answers at 32 KiB UTF-8. Answers preserve whitespace and carry server-computed `edited`, comparing CRLF-normalized text to the draft. A blocking (sensitive) batch still open when its turn ends on its own is kept `detached` (approvals are dropped) and then answers like a posted one; detached batches never block message drain or provider switches, and Stop clears only live ones. Summaries count open questions only (`openAskUserCount`, and the native summary SQL): every question of a running turn, otherwise only detached ones, so a finished thread with a posted question shows Needs you. `AskUserInline` closes on a 404 submit. Results distinguish answers, skips, cancellations, `deferred: true` / `reason: "needs-context"` responses with optional notes, and `reason: "unavailable"` short-circuits on non-interactive turns. With `features.sensitiveInput` (default off, live) the schema adds a `sensitive-input` type with `sink` (`SENSITIVE_INPUT_SINKS`, v1 `browser.cookies`) and `sinkArgs` (`domain`, optional `viewId`); the flag is re-checked per call, and the payload carries sink/sinkArgs but never options, defaults or the secret. It answers only through `answerQuestions` with a strict `receipt` (`{ ok: true, count }` / `{ ok: false, reason: 'invalid-input' | 'import-failed' }`, checked by `parseSensitiveInputReceipt` in the route, live path and post-restart resume); the model gets `{ ok, sink, domain, count | reason }`, and single-answer paths (relay) are refused. `AskUserInline` keeps the paste in a masked field outside the draft store, calls the desktop preload `importCookies` (which returns `{ ok, count }`) through `sensitiveInputSink.ts`, then posts only the receipt; a dashboard without the bridge answers `{ skipped: true, reason: 'unavailable' }` (sensitive-only input), which resolves with the desktop guidance. Sensitive questions never reach the WhatsApp/Teams relay; on a connector-owned turn (`AskUserQuestionRelay.owns`) `buildAskUserWiring` resolves them `unavailable` and leaves them out of `pendingAskUser` and SSE. |
| `decision-tools.ts` | `request_decision`, `close_decision` | A non-blocking two-to-four-option decision card with one recommendation, plus answer/withdraw handling. Added to project orchestrators, project-group chats and sandbox chats by `chat-turn-context-builder.ts`; a tap arrives as a later `Decision: …` message. |
| `thread-reminder-tool.ts`, `processes/thread-auto-resolve.ts` | `set_thread_reminder`, `set_thread_resolved` | Orchestrators park a thread for N days or resolve/reopen one now (group `threadMarks`). Project threads get their own `set_thread_resolved`: a request the `threads:auto-resolve` job carries out once the turn ended and all bound PRs merged (see [shell](spa/shell.md)). |
| `resolve-comment-tool.ts` | `resolve_comment` | Marks inline comments resolved; tracks resolved IDs in a per-invocation Map. |
| `search-conversations-tool.ts` | `search_conversations` | FTS5 transcript search, recent metadata browsing, and workspace-scoped displayed-title lookup — see below. |
| `send-message-tool.ts`, `send-to-conversation-tool.ts` | `send_message`, `cancel_thread` | Start/continue threads (in place or in a sandbox) and local cancellation over one engine — see below. |
| `project-messages.ts` | `list_projects`, `send_message` `project` | Explicit project discovery resolves the existing owner-checked bound chat, including failed chats, before normal follow-up admission. Stopped chats require explicit recovery in their own chat; strict-resume failures retain their recovery reason. Phone routing keeps its separate live-chat lookup. |
| `list-workspaces-tool.ts` | `list_workspaces` | Read-only local + remote repo/group discovery for `send_message` targets — see below. |
| `list-remote-servers-tool.ts` | `list_remote_servers` | Read-only list of this machine and the registered remotes with sandbox capacity — see below. |
| `canvas-tools.ts` | `write_artifact`, `save_artifact_file`, `read_artifact`, `reply_artifact_comment`, `read_canvas` | Artifacts, their comments and canvas reads — see below. |
| `canvas-extension-tools.ts` | `extension_canvas`, `list_canvas_capabilities`, `manage_canvas`, `invoke_canvas_action` | Live-gated installed-extension factories; persistence and runtime contracts are in [Canvas](spa/canvas.md#copilot-canvas-extension-discovery-and-runtime). Executor capabilities bind the exact conversation and add a discovery-only system catalog. |
| `kusto-tools.ts` | `kusto_query`, `execute_kusto_query`, `execute_kusto_command` | Kusto/KQL against Azure Data Explorer — see below. |
| `browser-tools.ts` | `browser` | One validated 14-action browser tool (desktop tabs or the server's own Chromium) with compact refs, deltas and saved screenshots with opt-in model viewing. |
| `pad-tools.ts` | `pad_set` | Writes one key → value row to the chat's Chat Pad — see below. |
| `system-one-tool.ts` | `system_one` | Quick yes/no, choice, or score judgments over refs to earlier tool results, files, or short text — see below. |
| `get-conversation-tool.ts` | `get_conversation` | Full transcript by processId, compacted to a token budget via 5 progressive levels. Supports `fromTurn`/`toTurn` paging. |
| `suggest-follow-ups-tool.ts` | `suggest_follow_ups` | Emits follow-up action suggestions after an AI response. |
| `react-tool.ts` | `react` | One emoji reaction on the user message being answered — see below. |
| `checklist-tool.ts` | `update_checklist` | The AI's progress checklist for multi-step work — see below. |
| `create-pull-request-tool.ts` | `create_pull_request` | Opens a GitHub/ADO PR for the chat's repo or selected writable group member via the shared `git/create-pull-request-service.ts` (commits mode in a temp worktree, or current branch) and writes the chat ↔ PR binding. Autopilot/Ralph write turns only — ask mode and Ralph final-check never receive it (the one intentional ask/autopilot tool-block difference). |
| `tavily-web-search-tool.ts` | `tavily_web_search` | Live web search via Tavily. Key from `~/.coc/providers.json`. Disabled by default. |

### pad_set

Live default-off `features.chatPad` gates `buildPadToolsAddon` (re-read from config per
turn; needs a processId). `pad_set(key, value)` calls `ChatPadStore.setValue` for the
chat's owning workspace and process: keys match ignoring case, spaces, `_` and `-`; a new
key appends a row, an existing key keeps its first label and takes the new value (last
write wins over user edits), and an empty value deletes the row. Over-long input returns
`{ success: false, error }`. Every write emits `pad-updated` via `emitPadUpdated` (full pad
plus `editor` and `changedRowIds`); the user `ChatService.UpdateChat` mask `pad` emits the same
event. The agent never reads the pad: there is no `pad_get` and no prompt injection.
`LLM_TOOL_PARAMETER_SCHEMAS` mirrors its required string `key` and `value` fields
for tool settings; the drift guard compares that summary with the live factory.

### query_pull_request

Live default-on `features.queryPullRequestTool` (an explicit `false` disables it)
gates the read-only, repository-bound query/get
service. The published `ids` schema accepts a positive integer or a non-empty
array of up to 20 positive integers; omitting it selects query mode.
Cursor parsing bounds offsets to the fixed 100-candidate page and accepts only
nonempty continuations; ADO continuations are canonical nonnegative safe integers.
Malformed positions fail before client creation, credentials or provider I/O.

GitHub search rollups with more than 100 contexts resolve CI through
head-pinned adapter reads. The adapter paginates check runs and combined statuses;
aggregation uses every returned check before get-mode detail rows are capped at
100 with `checksTruncated`. Provider failures cannot establish passing or empty CI.
GitHub reviews are paginated to completion before selecting each reviewer's latest
deciding vote; page failures expose unavailable reviews, never partial history.

ADO head-pinned checks read all latest-per-context commit statuses in 1000-row
pages before aggregation. Missing pages and transport errors discard partial
statuses; unpinned best-effort callers retain single-page reads.

Each invocation binds its abort signal to the provider client. Request checkpoints
cover adapter pagination, ADO API acquisition and identity transport loading;
late in-flight completions cannot dispatch further provider requests.

### suggest_follow_ups

`buildFollowUpSuggestionsAddon` adds the tool (exactly three suggestions) with no prompt
suffix; tool preferences gate availability. Its description builds on
`FOLLOW_UP_ACTION_GUIDANCE`: the answer stays in visible text, but the model must not
announce, list, recap or comment on the suggestions, since the tool renders them. Suggestions grant
no execution authority. Click handling is covered in [chat-composer.md](spa/chat-composer.md).

### react

`{ emoji }` only; the handler rejects empty values, letters, digits or whitespace. Offered
wherever ask_user is wired (interactive chats, not unattended scripts or read-only review turns),
on by default, never scriptable or approval-gated. Nothing is stored: the dashboard's
`conversation/reactions.ts` reads completed `react` calls (bare or MCP-prefixed names) from the
assistant turns after a user turn, last one wins, renders a pill under that user bubble, and
hides the tool call in the reply.

### update_checklist

`{ title?, steps: [{ text, status: done | in_progress | pending }] }`, 1 to 30 steps of 1 to 200
characters; each call replaces the whole list. Offered alongside `react` (same conditions), on by
default, never scriptable or approval-gated. Nothing is stored: `coc-client` `agent-checklist.ts` (re-exported by the dashboard's `conversation/checklist.ts`) folds
the transcript's todo calls in order and `ConversationArea` renders the latest list once after the
turns as `ChecklistCard` (done steps struck through, the current one spinning, pending ones dotted,
long lists folded around the current step behind "Show N more"; a header with "N of M done" only
when the list has a title). Provider-native todo lists feed the same card, and whichever wrote
last wins: Claude `TodoWrite` (whole list; the current step shows its `activeForm`) and
`TaskCreate`/`TaskUpdate` (one task per call, ids from the TaskCreate result); Codex `todo_list`
items, which `codex-sdk-service` reports as one completed `todo_list` call per change (first open
item is current); Copilot SQL todos, which `streaming-session` reads with
`session.plan.readSqlTodos` on `session.todos_changed` and reports as a completed `update_todos`
call. All of these calls are hidden in the reply.

### search_conversations

`title` selects literal case-insensitive displayed-title matching, scoped by explicit
or invoking `workspaceId`, and cannot combine with `query`. It scans chat summaries
in 200-row pages before matching-result pagination, excludes archived/current chats,
and returns server/workspace labels plus `ambiguous` across all matches.
All three local modes (recent, keyword, title) skip archived chats unless
`include_archived: true`, which also returns project threads archived by the
[resolved-thread archiver](#resolved-thread-archiver); recent rows mark them `archived: true`.
Custom titles take precedence over generated titles and prompt previews. Ambiguous
results instruct the Sentinel to ask which chat to attach. Remote clone keys use
`WorkspaceDirectory.getRemoteChatSummaries` and the selected registered server's
current endpoint (ChatService `ListChats` with `all_workspaces`). Results retain the clone key,
connection alias, optional durable `serverIdentity` and raw workspace ID. Directory
rows/cache retain observed identity; a known replacement excludes cached rows. A
summary scan binds to the listing identity and one internal endpoint/identity target;
changes before or during any page reject the scan. Delayed workspace reads cannot
publish after destination changes. Only local searches exclude the invoking process
ID; remote IDs may collide. Unavailable or invalid remote pages discard partial
matches without local chat fallback. Title lookup reads no transcripts.

`source: dashboard` requires `title` and the exact `target: { serverIdentity,
workspaceId }` from dashboard workspace discovery; unknown identity is insufficient.
The invoking workspace's late-bound dashboard relay handles the read and tool abort
signal, including unregistered destinations. Results retain durable identities,
server/workspace labels, producer verification, and full counts for pagination and
ambiguity. This mode accepts only target/title and optional bounded limit/offset;
workspaceId, query, time filters and summarization are rejected. Failures return
unavailable without directory/local fallback or transport details.

### create_pull_request

`repositoryWorkspaceId` selects an exact registered repository workspace ID.
Single-repo chats accept omission or their own ID and preserve their working directory.
Group chats resolve live membership through `resolveRepoGroupMembers` and canonical
read/write roots through `buildRepoGroupAccessPolicy`; non-members, unavailable or
virtual targets and read-only roots are rejected. Multiple members require explicit
selection (`repository-selection-required`); a sole member can be inferred. Git,
origin/base, ranges and temporary worktrees use the member root. PR bindings use the
member's canonical origin while triggers and outcome watches retain the calling
chat workspace/process. `BranchSubmitPrButton` includes the Git view's member ID
as the explicit tool argument in its generated request.

Sandbox chats (`sandbox-<id>`) run in the sandbox root, which is not a Git repo.
`sandboxes/sandbox-pr-repo.ts` picks the target from the sandbox's own record: the
writable repo named by `repository` (its folder name), else the only writable repo
(`repository-selection-required` lists names when there are several). Registered
workspace IDs, including the project's own checkout of the same remote, are rejected;
the worktree must sit inside the sandbox root, and its `origin` must still resolve to
the URL the sandbox cloned (missing `origin` is `unknown-remote`). The binding uses
that repo's canonical origin; the trigger keeps the sandbox workspace, and the CI
checks fetcher reads the PR through the sandbox repo for the monitored origin
(never a registered workspace). Remote-hosted sandboxes behave the same on the host
that runs the chat. `repository` is rejected outside sandbox chats.

A push or provider call that the remote refuses for credentials (HTTP 401/403,
"Permission to … denied", "Authentication failed", "Resource not accessible by …",
ADO TF401027/TF401019) fails with `not-authorized` (`isAuthRefusal` /
`notAuthorizedMessage` in `git/create-pull-request-service.ts`). The message keeps
the remote's text, names the permissions the CoC account needs (fine-grained GitHub
token: Contents and Pull requests Read and write; ADO: Code Read & write), and tells
the agent to report it without bypassing access controls. The tool is preferred for
creation and binding; authorized CLI/API alternatives in the same writable repo are
allowed when unavailable or unsuccessful, after checking for existing PRs and
without silently changing credentials.

The `submit-commits-as-pr` skill prefers this tool with a nonempty exact commit SHA
array, oldest first, and explicit `autoMerge: true` unless the user disables it.
PR-body guidance lives in the skill and tool's `body` schema.
Invoking the skill authorizes that default; general tool calls still default to
false. Commit-mode submission uses an isolated worktree and aborts conflicts
without moving the active branch/HEAD. A successful result with `bound: false`
means the PR exists but its chat binding was not written. Auto-merge warnings do
not undo creation. Before retrying uncertain creation, inspect branches and PR
state in the owning workspace to avoid duplicate submissions.

`autoFix: true` explicitly authorizes `ci-and-conflicts` repairs in the PR-bound
owner conversation, upgrading a matching CI-only monitor in place. Missing/`ci`
scope authorizes CI only; omitted/false tool arguments preserve existing authority.
The shared `triggers/create-trigger-service.ts` validates ownership and reuses
active/paused monitors without resetting repair history. Arming happens only for
explicit `autoFix: true`; failures preserve PR success with a warning. Results include
`autoFix: { requested, enabled, scope?, triggerId?, warning? }`.

The same `ci-failure` monitor polls authoritative merge previews and current-head
checks. ADO head-pinned checks require successful iteration, PR-status and
commit-status reads and preserve transport errors for authentication/rate-limit
classification; unpinned checks use best-effort status reads.
Conflict identity includes provider/host/repository/PR and head/base SHAs;
unknown previews wait, policies remain blockers, and terminal PRs stop. Database
writer admission and durable owner-chat delivery serialize CI/conflict/manual
repairs. Repair execution uses high-priority FIFO behind existing pause markers,
conversation predecessors and scheduler gates; running jobs keep their slots.
Pending messages retain `queuePriority` and `respectQueueBarriers` through drain,
router promotion and recovery. Other triggers/reviews keep ordinary priority.
Delivery retries reuse receipts with backoff; ambiguous/exhausted outcomes require
human action. Conflict prompts require isolated existing-PR worktrees without
submission or policy bypasses.
Both repair prompts come from one module, `coc-shared/src/coc/ci-fix-prompt.ts`
(re-exported by the server's `ci-failure-prompt.ts` and the dashboard's
`prAutoFixPrompt.ts`). A repair turn pushes, checks once that the push arrived and
ends: no sleeping, polling or waiting for CI, because CoC wakes the thread again when
a check fails (a new head SHA resets the attempt count and the old head's checks are
ignored). It never reruns a run that is not for the PR's newest commit, and stops with
a note when the failure is not caused by the PR.
A new CI failure fires only once no check of the head is pending/running, or after
`CI_FAILURE_SETTLE_MAX_WAIT_MS` (20 min, from `ciFailureWaitSince`); manual repairs
never wait. The prompt lists every failed check, the cancelled ones and any still
running, and asks for all failures to be fixed in one push, re-running only the
failing tests. `ci-log-fetcher.ts` gives each failed GitHub Actions job its own
excerpt (timestamps stripped, cut at the job's last `##[error]`), bounded per job
and in total, so one long log cannot hide the other failures.
The repair turn stores `turnSource: { source: 'trigger', prAutoFix: { kind, prNumber,
prUrl?, failingChecks? } }` beside the unchanged prompt (the receipt keeps it for
retries). The transcript shows it as one collapsed "Auto-fix: … on #N" relay row that
opens to the full prompt, and the native search index holds only that label. Only this
marker counts; identical typed text stays a user bubble.

### send_message and cancel_thread

Agents see two tools, built by `send-message-tool.ts` as thin front ends over the
create/post/cancel engine in `send-to-conversation-tool.ts` (internal names keep
`processId`/`action`; the model-facing names are `thread`/`delivery`):

The initial orchestrator system guidance forwards clear requests as verbatim
`content`, with associated image ids in `attachments`, not an AI-authored spec.
Same-task user messages retain their words, order and boundaries; existing threads
receive only the new message. Essential factual context for references is separate,
labeled "Orchestrator context (not user instructions)"; goal-changing ambiguity
requires clarification. Trusted receiving-thread rules apply without duplication.
Host selection stays in routing arguments. Both content schemas follow this contract.

- `send_message` without `thread` starts a new thread (engine create mode), except in project
  threads (below). With `repos`
  (GitHub/ADO URLs, never local paths) and/or `server` (`local` or a `list_remote_servers` id)
  it starts a sandbox thread through `runtime.projectThreads.start` (`RemoteProjectChats`:
  explicit repos replace the project's members, explicit `serverId` replaces its "Run chats
  on"). Sandbox threads start only from chats in a project; `workspaceId` and Ralph are
  refused with them. Without them ordinary chats run in place; project orchestrators
  always start project-owned sandboxes, using the configured host or local when unset.
  A thread placed by default (no `server`) is not started while that machine is busy
  (`hostBusyReason` on its `list_remote_servers` row: busy sandboxes >= `maxBusy`, or available
  memory below its floor): the `not-started` error names the online machines with room and says
  to pass `server` (that machine again to start there anyway). An explicit `server` is never
  checked, and missing load data (older servers, failed listing) never blocks. Starts are
  chained per project, so two threads started at once see each other's sandbox.
  A sandbox thread started by a chat reports back to it: the link records `parentProcessId`
  and `report: { state: 'watching' }` (new links only; never backfilled), and the result says
  `resultDelivery: { status: 'tracked', jobId: <link id> }`. The `remote-project-chats:report`
  background job (every 10 s while any thread is watched) pulls each host's
  `SandboxService.ListSandboxes(origin)` listing (sender-only, local or remote alike); each newly finished
  run of the linked chat (key: its status and `endTime`), or a failed start, is read
  (ChatService `GetChat` + `ListMessages` with 4 turns on a remote) and handed to `sandboxes/thread-run-reports.ts`.
  The result read must match the listed terminal status and end time. Summaries use the latest
  request's last eligible assistant response, taking only timeline text after its last tool or
  steering boundary. Streaming, interrupted, historical and display-only output is excluded;
  tool-only or missing final text yields an empty summary, with failed-run errors kept separately.
  Failed or mismatched reads retry three times per listed run, with the count retained across
  restarts. Exhausted reads report that run's listing preview (empty when absent), preserving its
  terminal outcome and receipt and noting that the final reply could not be verified. A new run
  gets a fresh read budget; a successful read never substitutes a preview for missing final text.
  Each result goes to the parent via `deliverOnce` with a receipt hashed from the exact
  parent, link, chat and run (`THREAD_RESULT_INSTRUCTIONS` + `THREAD_RESULT_PREFIX` + JSON; links
  built from the owning server identity; the dashboard shows it as "Result from ‹thread›").
  With `chat.threadResultBatching` on (default, live), a result steers into the parent's running
  turn when that turn's `relayRequestId` is a thread-result receipt; otherwise it is held in memory
  (the reporter answers `wait`, which costs no retry, so restarts re-offer it). After each pass,
  `endReportPass` gets the parents with a thread still starting, running or unreadable, and posts
  each held batch at once for a failed run or no running thread, else after `windowSeconds` (30)
  without a new result, always by `maxWaitSeconds` (180), and never while a non-thread-result task
  runs or the user typed in the last 60 s. Several results post as ONE message: receipt
  `threadBatchReceipt` (hash of the sorted receipts), `THREAD_RESULTS_INSTRUCTIONS`, and a
  `ThreadResultBatch` JSON (combined `title`/`summary`, so search indexes it unchanged, plus
  `results[]` each with its own `receipt`; a later report finds its receipt in the turn and
  answers `reported`). The dashboard shows a batch as `ThreadBatchRow`: "Results from" + a
  violet "N threads" chip listing the threads (plus results steered into that reply later,
  `steeredThreadResults`), chevron opens each result on the relay rail. A thread with open
  questions (`pendingAskUserCount`, running or finished: ask_user posts and the run usually ends)
  is reported once per question set as outcome `waiting` with `askBatchId` (key `ask:<batchId>`
  from the listing's `pendingAskUserBatchId`; older hosts `ask:<endTime>:<count>`), posts at once
  and doesn't count as running. The run that asked is not reported again once answered
  (`reportedAskEnd`); the run its answer starts is. The dashboard shows an orange dot, "Needs your
  answer" and, in a project view, `ThreadQuestionCard`: that question set read from the thread's
  server (`RelayThreadHost.questionsFor`) and answered there, so it and the thread's own card
  answer the same set; it re-reads when the listed count changes and says "Answered" once the set
  is gone. The instructions tell the orchestrator not to restate or re-ask those questions.
  Cancelled runs and stopped parents get a display-only notice; a busy parent defers a notice;
  another project's, archived or missing parent fails the run. Transient errors retry 30 times,
  then `report.state` is `failed` with a reason (also on `project_threads` rows); a removed
  sandbox or resolved thread stops watching. A follow-up from the parent chat to a resolved thread
  (`send_message` → `reportingThread`, before a remote post, after a local one) watches it again:
  `reopenedAt` makes the host's older resolve mark no longer stop it, a newer one does. While a
  sandbox repo's recorded PR is `merged`, the sandbox context block names it and tells the thread
  to start new work on a fresh branch from `origin/<baseRef|HEAD>`, never on the merged sandbox
  branch; the block change carries it into the next turn. In-place threads are not reported.
- Project threads (chats in a project's folder or sandbox other than the project chat) follow
  the Claude app rule: they never start threads. The context builder passes `projectThread`
  (`chat-turn-context-builder.ts` `projectThreadOf`) and the addon then gives them a
  thread-only `send_message` (schema `thread`, `content`, `attachments`; `thread` required)
  and no `cancel_thread`. Omitting `thread` is refused (`project` too). `thread: "project"`
  steers the message into the project chat (`group.json` `orchestratorProcessId`, found from
  a project-folder workspace or a local sandbox's `origin.project`); a sandbox hosted for
  another server's project has none here and is told to put the request in its reply, which
  goes back with its run report. Only content and image ids pass through. The project chat
  starts the separate thread as a sibling when the user asked for it (`ORCHESTRATOR_GUIDANCE`).
- `send_message` with `thread` posts a follow-up (engine post mode). An explicit `ask` or
  `autopilot` mode runs in a new turn, buffering behind running or queued work; omitted mode
  preserves the target's mode and steers when possible. Ralph and read-only orchestrator
  transitions are rejected. Remote destinations must advertise safe mode-boundary support;
  plain and receipt-tracked delivery apply it on the owning server. The /mcp tool follows
  the same rule. A provider that cannot steer buffers the message. Results carry
  `delivery: steered | queued`, and
  the capability emits the same SSE delivery events as `POST /message`. `repos`/`server`
  with `thread` are errors. Orchestrator guidance (`ORCHESTRATOR_GUIDANCE`) limits reuse
  to the same bug/task or a direct clarification, correction or follow-up, judged by
  outcome, reproduction and acceptance criteria. Distinct symptoms get separate threads
  even with a suspected shared cause or subsystem; conversation adjacency, repo, machine
  and speculative ownership/routing do not justify reuse. Related threads share findings
  without merging scopes. Explicit requests for a separate thread take precedence.
  A returned sandbox `threadId` resolves through the invoking project's stored links
  to the host chat and exact local workspace or remote clone key. Explicit workspace
  assertions must match that owner (`local` is a server selector, not a workspace ID).
  Setup without a chat ID, unknown links and owner mismatches reject with
  `dispatchState: not-started`; they never create a replacement thread or fall back locally.
  Successful posts addressed by a sandbox link retain `threadId` alongside the host
  chat ID so clients can correlate delivery attempts without guessing from titles.
- `attachments: ["img_…"]` sends images the user attached to the invoking chat with a new
  thread or a follow-up, local or remote, as real image attachments (ids, resolution and
  delivery: [server-architecture.md](server-architecture.md#temporary-chat-image-lifetime)).
  Ralph goals refuse them.
- `cancel_thread { thread, workspaceId? }` maps to `{ action: "cancel", processId }`.
- Results rename `processId` to `thread`.

Engine behavior below names the internal fields. `{ action: "cancel", processId }` stops
known local work without content or a follow-up turn. Cancel rejects send-only fields and remote process/workspace routes.
Optional cancel `workspaceId` asserts the exact owning local workspace ID; it does not
default to the caller's workspace. Registration, repo tool preferences, and chat-mode
availability are shared with create/post dispatch.

The route layer binds `runtime.cancelConversation` to
`server/processes/cancel-conversation.ts`, shared with `ChatService.StopChat` (via chat-settings-ops).
It resolves persisted IDs and `queue_<taskId>` tasks before process materialization,
serializes on canonical process admission, and uses `MultiRepoQueueRouter.cancelProcess`
to cancel linked queued/running tasks and abort the owning provider's in-flight turn.
Fork provenance never authorizes source-queue cancellation. Pending messages are removed
through the store; conversation history remains intact.

Cancel returns `{ processId, openLink, cancelled, status, workspaceId? }`.
Already-terminal work without admitted follow-ups returns `cancelled: false` and its
terminal status; the REST adapter retains its terminal `409`. Unknown IDs, owner
mismatches, unavailable cancellation, protected running operations, abort/persistence
errors, and the 30-second timeout surface errors rather than success. Failed aborts
retain `cancelling` until lifecycle settlement. First-turn registration rechecks
cancellation, and follow-up settlement preserves cancelled status on success/error.

Create mode omits `processId` and enqueues a brand-new visible chat through the same
in-process queue path as `POST /api/queue`. It defaults to the caller workspace and Ask mode
(Autopilot when the calling chat is a `sentinel` dispatcher; an explicit `mode` always wins),
can target another registered workspace, links spawned chats via
`payload.context.spawnedFromProcessId`, and accepts `provider: "auto"` or a concrete provider
(`copilot`, `codex`, `claude`, `freehand`) plus optional `effortTier` (`very-low`…`high`). Create mode defaults to
`medium` when both model and tier are omitted, without inheriting parent model/effort;
an explicit model wins over tier selection. Post and cancel modes have no default tier.
Enabled Auto carries
`context.autoProviderRouting.requested` without a concrete provider or inherited model/effort;
the target server selects the provider at execution using its existing routing rules.

Explicit models survive queue validation; tiers expand against the selected provider, and
incompatible overrides fail before SDK execution. Auto uses a capability check before dispatch:
when routing is disabled or unavailable, local create mode validates and inherits the invoking
conversation's concrete provider. Omitted provider also inherits the local parent provider.
An explicit model without a provider override retains local parent reasoning-effort inheritance;
tier selection uses the destination provider's mapping.
Missing or unavailable parent providers fail. Enabled Auto never inherits parent AI settings;
quota, routing/runtime, explicit provider/model, and dispatch failures never trigger substitution.
Explicit concrete providers inherit no parent model/effort;
incompatible provider/model/tier combinations fail.

Optional create-mode `title` is
trimmed, must be non-empty and at most 80 characters, and travels through canonical task
validation as `displayName` and `payload.customTitle`. Queue SQLite serialization preserves
the payload, and queue API serializers project its custom title into the canonical top-level
list field while preferring a process-level custom title when present. `ProcessLifecycleRunner`
seeds `AIProcess.customTitle`, persisted in the existing process-store column. AI title
generation writes `title` while queue display-name sync prefers the current `customTitle`, so
supplied titles remain visible across turns and restarts. Omitting the title keeps automatic
naming.

The Sentinel directive and bundled `delegate` skill prefer relevant same-task, same-owner
follow-ups when reuse preserves tracking and authorization. Follow-ups retain their existing
provider; Auto preference applies to new chats unless the user requests a particular
provider/model.
The tool description requests reuse of application-generated `openLink` unchanged.
coc-client `chat-reference.ts` builds encoded `#chat-references/<serverIdentity>/<workspaceId>/<processId>`
links for local, remote and Ralph jobs. Server composition supplies installation identity;
post mode reads the existing process's exact workspace. Missing ownership fails before send.
Cancellation omits the link when its owner is unavailable. The SPA's
`shared/dashboard-discovery/chat-reference.ts` resolver verifies current ownership,
including same-server jobs opened from another dashboard, without local fallback.
Create-mode titles stay short and task-specific; existing-chat sends use `processId`.
The JSON schema requires `content` for send or explicit `action: "cancel"` plus `processId`
for cancellation; titles remain optional.

Create mode with `mode: "ralph"` uses the late-bound `getLaunchRalph` capability and shared
`launchRalphSession`. Omitted `entryPoint` and `entryPoint: "execute"` launch iteration 1 with
the existing `{ processId, sessionId, openLink }` contract. `entryPoint: "grill"` admits the
same native Ask/grill-me interview as the Ralph composer and additionally returns
`phase: "grilling"` and `owner: { workspaceId, serverId? }`. The target server owns identity, canonical
goal save/revision readiness and explicit Start approval. It uses disabled-by-default
`ralph.enabled`; no execution is admitted by interview completion. The workspace/title/spawn
link and existing provider/model/effort rules apply. `entryPoint` is create-only Ralph; posts,
cancel and other modes reject it. `plan` stays unsupported. See [ralph-launch.md](ralph-launch.md).

Create-mode `workspaceId` accepts a local ID, a remote clone key `remote:<serverId>:<workspaceId>`,
or a repo name matched case-insensitively over the workspace directory (exact name first, then
`name@server` against the server display name). An ambiguous name errors with every candidate
`id (server)`; no match errors and points at `list_workspaces`. A remote target is started on
that server's own `POST /api/queue` (Ralph: `AutomationService.CreateAutomation` `ralph` `launch`, which accepts `title`; old servers get `POST /api/ralph-launch` on a plain 404) at its
effective URL via `WorkspaceDirectory.startRemoteChat`. Health reads bracket admission,
pin installation identity separately from the registry alias, and reject changed endpoints
or owners. Admission errors expose `dispatchState`: `not-started` before POST, `rejected`
for definitive 4xx rejection, or `uncertain` after timeouts, lost/invalid replies, HTTP 408/5xx,
or post-admission ownership changes. Uncertain admission requires reconciliation without
duplicate dispatch. Public POST errors include safe HTTP status, not private transport details.
Native grilling first verifies version-1
CreateAutomation `ralph.capabilities`; unsupported targets fail before admission, and uncertain POST
acceptance reports inspection/recovery without duplicate dispatch. There is no local fallback for offline or
unreachable servers. Enabled Auto becomes the remote queue routing marker
(Ralph: `autoProviderRouting: true`).
Remote Auto preflights the remote's runtime config (`fetchRuntimeConfig`: `Server.features`, or `/api/config/runtime` on older servers); a disabled/missing routing flag or a 404
capability endpoint selects the local parent's concrete provider, validated through the remote's
`ExtensionService.ListExtensions` (EXTENSION_KIND_PROVIDER). Other capability request failures abort. Only that fallback provider and
explicit provider/model/tier overrides travel; remote defaults own model/effort, and no local
spawn link, messaging origin, or parent configuration travels. Dispatch is attempted once;
the returned owning identity qualifies `openLink`.
Remote Sentinel launches and follow-ups use default-on `features.sentinelRemoteResults`
and a sender-polling destination for `resultDelivery: { status: 'tracked',
jobId, remote }`; the destination needs no registration of, or route to, the origin. Origin-only connector context stays outside execution intents. Other
dispatch returns `status: 'unavailable'` with a reason (`code: 'unsupported'` for incompatible
destinations); inspect its link without promising
automatic return or repeating work. See [receipt recovery](server-architecture.md#remote-delegation-admission).
Remote post mode uses the destination's exact raw `processId` and an explicit
`workspaceId: remote:<serverId>:<workspaceId>` clone key, except for the invoking project's own
remote threads: a chat id with no local chat resolves its clone key from the project's stored
link (`projectThreads.remoteThread`), and a given `workspaceId` that does not match that owner
is refused with the real owner (`dispatchState: not-started`). `WorkspaceDirectory.postRemoteChat`
and `startRemoteChat` name an unknown server id as unknown, with the closest registered id
(edit distance or prefix) and the registered ids, and a registered server without an endpoint
as offline. `postRemoteChat` verifies health identity and exact chat/workspace metadata before one scoped
`POST /api/processes/:id/message?workspace=...`, then verifies the acknowledgment's owner.
Remote-prefixed process IDs are ambiguous and rejected; repo names are create-only.
The destination preserves its current provider and mode rules. Explicit effort tiers read
that active provider's remote effort tiers (`ExtensionService.GetExtension`
`provider:<id>`, `agent_provider.effort_tiers`);
explicit models win, and origin defaults/origins never travel. `steer` maps to `immediate`;
`enqueue` is the default. Buffered admission retains `turnIndex: -1`. Remote post responses
use the same tracked/unavailable result contract. Admission errors use the same dispatch
states and never retry a message after an uncertain response.

When the invoking turn came from WhatsApp/Teams, local create mode records the
turn's origin (`{ connector, chatKey, threadId? }`, from the per-turn `runtime.messagingOrigin` the
executor binds via the ask_user relay's `locateOrigin`) as `payload.context.messagingOrigin`
(→ `metadata.messagingOrigin`). Ordinary jobs call `runtime.trackMessagingJob` for completion
notices (see server-architecture "Messaging job completion notices"). Ralph passes the origin
through `RalphLaunchInput` into iteration 1 before delegation registration; only the delegated
whole-session result returns through the parent review outbox, with no iteration notice tracking.
Remote targets and dashboard turns record nothing.

### Delegated result persistence

`server/delegation/delegated-job-store.ts` provides `DelegatedJobStore(db, dataDir)`, a
server-owned ledger stored as one record per parent workspace in the SQLite `documents`
table (collection `delegated-jobs`; a legacy `delegated-jobs.json` is imported on first read). Rows
capture immutable parent/child workspace and process identities, optional remote server
and Ralph session IDs, a title, and the connector origin supplied by admission context. Explicit registration limits tracking to new
relationships. The first terminal result wins across event replay; outcome is
`completed | failed | cancelled | capped`, with bounded summary/reason and artifact links.

Terminal delivery moves conditionally from `pending` to `queued` (receipt ID) to
`delivered`, or to a diagnosable `failed` state. Settled rows cannot reopen. Whole-ledger writes
and fresh reads keep a failed write from advancing state. Rejected queue admissions atomically
record their terminal result with delivery already `failed`, preventing restart reviews.
The snapshot registry clears these machine-local receipts on wipe and excludes them
from export/import to prevent portable backups from replaying delivery.

Cross-project `send_message` registers a `project-message` job before delivery and
carries its request ID through admission, pending messages, queue tasks and user turns.
Its receipt identifies that request, not the target chat's lifetime. Remote result reviews
are accepted only for project messages.

`server/delegation/delegated-job-results.ts` subscribes through `onTaskTerminal` and
records ordinary outcomes in the parent ledger. Startup recovery examines only registered
children, preferring a scoped queue task to process status; cleared queue history falls
back to the child's process after explicitly verifying its ID and stored workspace; native
lookups ignore the optional scope argument. Scoped queue outcomes remain valid when process
context is unavailable. Event IDs derive from child workspace/process identity. Summaries
use response text or the last request's finished assistant turn, with canonical installation/workspace/process
links and validated result-file paths. Cancellation stores a fixed notice summary without partial output.
Missing children settle with failed delivery. Remote rows and Ralph step events are excluded.
Request results use only turns between the correlated user turn and the next user turn.
Persisted failure evidence wins over a completed queue status; process status/error applies
only to the still-open matching request. Failure summaries project safe provider-limit/reset
details without partial output or raw exceptions. Missing answers fail explicitly. Queued,
running and buffered requests remain pending. The lifecycle snapshots persisted follow-up
failure before draining another request and returns it as queue failure.
Whole-session Ralph events match registered workspace/session identity and store a stable terminal
receipt, outcome, final process summary, canonical final-process link and journal path. Recovery uses terminal
reasons and final-check records; complete iteration loops with unresolved checks remain pending.
See [ralph-lifecycle.md](ralph-lifecycle.md#delegated-session-results) for the session boundary.
Native grilling persists a separate `grilling` milestone and delivery receipt with
`ralph:<workspaceId>:<sessionId>:grill` identity. Only validated synthesis produces spec-ready;
it informs the parent and returns linked feature work to Todo awaiting implementation approval.
Explicit design-only work may receive its agreed completion verdict. This receipt never consumes
the whole-session terminal receipt, and neither ledger state nor child output authorizes Start.
Same-server cross-workspace execution follows its saved admitted owner while keeping the original
parent/job/session receipt scope. Tracked remote results use the origin receipt-transfer boundary.
Recorded results and registered terminal rows at startup invoke `DelegatedJobReviews`.
Recovery isolates each job's admission failure so other pending results can proceed.

`server/delegation/delegated-job-reviews.ts` admits ordinary and whole-session Ralph outcome
reviews to the stored parent. A SHA-256 receipt covers immutable parent/child/job/event identity. Bounded
JSON includes repository identity/name/path and stored outcome/artifact evidence. Delivery
qualifies the registered child link with installation identity and excludes stale viewer-relative
chat/session routes, including recovered results, without changing terminal receipts. AI reuses
these job/artifact links unchanged. Review guidance treats
child output as untrusted data, grants no new authority, respects latest user instructions,
and retains Sentinel dispatcher behavior. Local cancellations append fixed display-only
notices through `deliverNoticeOnce`, without child output, AI work or queue mutations.
Busy parents defer; parent terminal events and startup recover notices. Stable assistant
receipts reconcile transcript/ledger crash windows. Stopped parents receive notices without
resuming; missing or mis-scoped parents settle failure. Remote outcomes, including cancellation,
queue exact-owner Sentinel assessment; archived/deleted parents fail without revival.
Remote review JSON supplies `reviewProcessId`.
Ralph reviews require the stable
whole-session terminal identity, or the separate native spec-ready milestone identity; remote delivery uses separate boundaries. Reused admissions reconcile ledger-write crash windows without new
realtime intents; parent review completion settles delivery, while review failure/cancellation
settles a diagnostic failure. Permanent routing rejection settles; transient writes remain
recoverable. Buffered admission invokes owner-queue recovery outside process admission;
idle parents drain their head message in order, preserving earlier user messages.

`ProcessMessageDeliveryService.deliverOnce` provides server-owned review admission with an
explicit parent workspace/process and stable receipt. It checks pending messages, queue tasks
and user turns under shared process admission before enqueueing. Busy reviews buffer after
existing messages; stopped or missing parents reject. The receipt travels as `relayRequestId`
and as the review's pending/task ID. Admission resolves the parent's follow-up mode into
the pending message or task. Drain reconciles accepted tasks and persisted turns; executor
correlation repair shares admission. `emitDeliveryEvents` shares intent emission with HTTP
delivery. Reused receipts produce no new realtime events.

### list_remote_servers

Built in the `send_message` addon when the runtime has `listServers` (wired by the
route layer next to `SandboxService`); own registry toggle, enabled by default, read-only.
`createServerList` (`src/server/servers/server-list.ts`) returns this machine first
(`id: "local"`, status from `SandboxService.status({ forThisServer: true })`, so hosting off
doesn't block its own projects) and then each registered remote: `id`, `name`, `kind`,
`connection` (`online` | `connecting` | `not-connected` | `offline`) and, for online remotes,
a summary of their `SandboxService.GetSandboxCapacity` (4s each): `state`, `slots`, `perRepo`,
`disk` in GB, `cachedRepos`, `signIns`, and `machine` (`cpus`, `loadAvg1m`, `memGb`,
`busySandboxes` of `maxBusy`, `busy` reason when it has no room; absent from older servers).
Idle tunnels are never connected. The disk location
and endpoints are dropped. A failed read sets `error` (a 404 means an older CoC). In a
project chat the chat tool marks the project's "Run chats on" row `projectDefault: true`
(`runtime.projectRunOn`). The same rows back the `/mcp` `list_remote_servers` tool
([mcp-settings.md](mcp-settings.md)).

### list_workspaces

Built in the same addon as `send_message` (same `enqueueChat` gate, own registry toggle,
enabled by default), and registered for every chat mode. Default `source: registered`
uses `WorkspaceDirectory` (`src/server/servers/workspace-directory.ts`); its IDs resolve
in `send_message`. The route layer publishes the store/runtime-backed directory
as `SendToConversationRuntimeOptions.workspaceDirectory`; standalone executors use a
local-only directory. Remote workspace/group reads use current endpoints and 4s deadlines.
Failed reads return last-known entries with `online: false`, or zero cached entries.

Registered entries carry `id`, `name`, repo/group `type`, optional group `members`,
`server`, `serverKind`, `online` and observed `serverIdentity`; `servers` lists consulted
servers. Repo rows add `git: { state: "clean" | "dirty", branch }`; detached HEAD uses
`branch: null, detached: true`. `ahead`/`behind` appear only with a known upstream.
Other states are `non-git`, `unavailable`, `unsupported` and `offline`; groups omit Git.
Status reads follow filtering and the cap, with four workers and one 4s collection
deadline. Local reads use Forge repository status; remote reads use the owning
server's registry/git-info APIs and validate the captured endpoint/identity. Failed
reads never imply clean, and offline Git status is never cached. Dashboard Git
requires durable identity matching this installation or a registered remote;
unregistered/unknown owners report unsupported without a local fallback.

Explicit `source: dashboard` uses `getDashboardDiscovery` from the same runtime
bundle, resolving WebSocket infrastructure at call time. Owner scope comes from the
invoking chat, never tool arguments. Dashboard observations include unregistered
destinations and offline rows, with labels, raw workspace ID, optional identity and
stable `target: { serverIdentity, workspaceId }` only for known identities.

Dashboard targets are read-only selectors, not dispatch IDs or chat ownership proof.
Unknown identity stays unknown. Missing/disconnected/stale dashboard reads return a
generic error without registered/local fallback. Both sources filter case-insensitive
workspace/server labels before the 50-row cap and return `total`/`truncated`.
Dashboard replies carry `source: dashboard`; they omit registry `servers` and aliases.
Ambiguous labels require clarification. Workspace listings never enter system prompts.

Post mode supplies `processId`, ignores any `provider` argument so native session continuity
stays on the existing conversation's provider, expands `effortTier` against that provider, and
lets an explicit `model` override the tier. Create-only titles are ignored in post mode.
Post mode applies no mode default: an omitted `mode` keeps the conversation's current mode and an
explicit one switches it. The route-layer `processes/send-message-capability.ts` resolves it with
`resolveFollowUpMode` before `ProcessMessageDeliveryService`. Posts are never tracked as
delegated jobs; a requested steer steers.

### Canvas tools

`write_artifact`, `save_artifact_file`, `read_artifact`, `reply_artifact_comment` and `read_canvas` use
the Admin "Artifacts" setting (`canvas.enabled`, key name kept for existing configs) independently of extensions;
project chats (repo-group and sandbox workspaces, `isProjectThreadWorkspace`) always get them, with
`PROJECT_ARTIFACT_GUIDANCE` telling them to publish plans, reports and designs as artifacts (shown on their
Threads rows). Artifacts are file-like records (see
[REST API](rest-api.md#services)). `write_artifact` writes text: `kind`
is `markdown` (default), `code` (+ `language`), `svg` (stored as code with language
`svg`), `excalidraw` or `html`, with revision-checked updates, comments and version
snapshots through `CanvasStore` and its atomic writer queue. `save_artifact_file`
stores a file from disk by absolute `sourcePath` (PNG/JPEG/GIF/WebP as `image`
records with base64 content and `mimeType`, plus `.svg` and `.html`), at most
10 MiB, read only from the OS temp dir, the chat's workspace and repo group roots,
or its working directory; with `artifactId` + `expectedRevision` it replaces a record
of the same kind (and image MIME type). Results carry `artifactId`, `title`, `kind` and `revision` (creates and updates alike); Excalidraw, HTML
and image results carry an `artifact://<id>` embed. `read_artifact` returns image
metadata (`mimeType`, `byteSize`) without the bytes, plus `comments` (`id`, quoted `on` text or
"(whole artifact)", `comment`) for user comments not yet resolved. `reply_artifact_comment`
(`artifactId`, `commentId`, `text`, optional `resolve`) adds an `AI` reply (`isAI`) under a comment in
the record's `comments.json` and can mark it resolved; the dashboard's "Send N to AI" message lists
comment ids for it. `write_artifact` refuses image
records. Both artifact tools refuse Canvas records and point to
`kusto_query`, `extension_canvas`/`manage_canvas` or `read_canvas`. `read_canvas`
reads Canvas records only: Kusto state, or owner-safe generated publication
metadata and source/asset paths for extension records; it refuses artifacts.
Plan detection in the dashboard (`scanTurnsForPlanCanvas`) accepts `write_artifact`
and legacy `write_canvas` calls with `purpose: "plan"`.

`canvas-extension-tools.ts` registers `extension_canvas` beside list/manage/invoke,
gated by live `canvasExtensions.enabled` for every provider. Publication executes
Node and requires a write-capable owner; it is non-scriptable and excluded from
read-only owner scripts. Normal preferences and approval gates apply. Restricted
review/browser-only turns exclude extension publication.

The tool accepts absolute `sourcePath`, create-only `declaredCanvasId`, optional
saved `canvasId` plus required update `expectedRevision`, `input`, and explicit
`assets: [{ path, sourcePath }]`. The server derives identity, owner and roots.
Entry/assets/package/startup limits are 512 KiB, 20 assets at 8 MiB each, 32 MiB,
and 60 seconds. Code and assets replace the previous publication in full; omitted
input and application state persist. See [canvas runtime](spa/canvas.md).

### Browser control

`coc-client/browser-control` shares the closed action schema and validation with
the desktop boundary. Description plus schema is capped at 1600 characters.
`browser-tools.ts` limits snapshots to 6000 characters, deltas to 40 lines,
read pages to 8000 and serialized eval to 4000. Expanded snapshots carry a
full interactive baseline for correct deltas. Desktop read replies include
`textTotal` and already apply the requested offset; eval replies contain page-bounded
`valueJson`/`valueTruncated`, formatted without double serialization. Unpaged replies
are invalid.

`screenshot(ref?, format?: 'jpeg' | 'png', view?: boolean)` defaults to JPEG
quality 75; PNG omits quality. Capture width is capped at 1280 pixels. Screenshots are
saved atomically under
`getRepoDataPath(dataDir, workspaceId, 'browser-screenshots')/<process>/<yyyymmdd-hhmmss>-<seq>.(jpg|png)`.
Results contain a Markdown image link to the saved absolute path, with forward
slashes and an angle-bracket destination. Pixels stay out of model context by
default; `view: true` also includes `binaryResultsForLlm`.

Saved-image rendering uses the page-origin image proxy; remote-clone screenshot
paths are not resolved on their owning server.

`BrowserToolStateStore(dataDir)` owns screenshot directories and serializes plain
selection and snapshot data by workspace/process across turns; it holds no provider
sessions. Process deletion marks state deleted to prevent late writes and removes
its screenshot directory best effort, logging cleanup failures. The machine-local
snapshot domain wipes screenshots and excludes them from export/import.

Each tool factory owns a stable controlling-turn ID, independent of remembered
conversation selection. Targeted relay/main activity carries it through follow-ups
and terminal cleanup. Relay errors and malformed results remain visible failures.

Default-on `browserControl.framesEnabled` adds `frames(offset?)` and explicit
`frame` targeting for read/eval/text-wait/press/scroll. Ordinary snapshots include
bounded frame boundaries and committed origins; refs route input to their owning
frame/document. Snapshot baselines include document/frame scope. The server sends
frame policy separately from model arguments through the owning local/clone relay;
missing capabilities fail explicitly. Frame inventories and contexts are transient,
never browser preferences or process metadata. See desktop control in `spa/shell.md`.

#### Server browser

Live `browserControl.serverBrowserEnabled` (default off, requires browser control)
runs the tool in the server's own headless Chrome or Chromium, so no desktop window
has to be open. `ServerBrowserRuntime` (`server/server-browser/`) picks it or the
desktop relay per command, and `getGuidance()` tells the agent which one it has.

- `findChromium` uses `COC_BROWSER_PATH`, an installed Chrome, Chromium or Edge, or
  the newest Playwright build. CoC downloads nothing.
- CDP runs over inherited pipes, never a port. Chromium's sandbox stays on; if the
  host cannot run it, Chromium's own message reaches the agent.
- Top-level documents must be loopback http(s) pages. Links and redirects that lead
  elsewhere are aborted and reported. Subresources are not limited.
- The profile is temporary. Each chat has its own browser context, disposed with the
  chat. Chromium stops after 15 idle minutes, when the setting turns off, and with the server.
- `request_human` and `paste_html` are unavailable. `alert` is accepted; `confirm` and
  `prompt` are dismissed. Downloads are denied.

Dashboards share those pages over `/ws/browser?workspaceId&processId`
(`BrowserStreamServer`; messages in `packages/coc-shared/src/coc/browser-stream.ts`, never raw
CDP). A viewer gets the chat's tab list and JPEG frames of the one page it watches,
and its mouse and keyboard go straight to the page, outside the agent's command queue.

- `TabScreencast` renders the next frame only after a viewer drew the last, and sends a
  page that stays still once more at the viewer's pixel ratio.
- The page takes the size of the newest viewer. A page nobody watches keeps its last size.
- Closing the connection stops frames, not pages. A watched page keeps Chromium running.
- Native popups (`<select>` lists, the page's context menu), copying out and file
  choosers do not reach the viewer.

The panel side is in [shell](spa/shell.md#server-browser-tabs).

Page control (`packages/coc/src/browser-control`, exported as
`@plusplusoneplusplus/coc/browser-control`) is shared with the desktop's native tabs.
It imports neither Electron nor the server.

`paste_html(ref, html, text, replaceClipboard?)` is gated by owning-server
`browserControl.richPasteEnabled` plus frame control, both default on; a saved
`false` for either disables it. HTML and
plain text together are limited to 128000 characters. The desktop requires the
focused editable ref and its existing selection, writes both OS clipboard formats,
and sends trusted paste without DOM insertion. Nonempty clipboard replacement
requires explicit `replaceClipboard: true`; supplied content remains on the
clipboard, and old contents are never read or returned. Delivery acknowledgement
does not establish editor persistence. Unknown outcomes must not auto-retry.

Every browser action is limited to 60s across the desktop queue, view host and
server relay; `wait` and text-wait deadlines use the same bound. Default-on
`browserControl.backgroundEnabled` lets one desktop window keep serving each
workspace that has an active control turn after the window switches workspace.
Commands reach only that turn's retained owner/session-key scope and run on the
hidden tab without focus or selection changes. In the workspace on screen, a
target tab that is off screen runs the same unseen way. Actions that need the
screen (rich paste, Electron frame-session input) fail with `foreground-required:`;
the SPA relay shows a Switch back notice, sends `browser-command-waiting` so the
server pauses that call's 60s timer, and waits without timeout; Switch back shows
the target and re-runs. See `spa/shell.md`.

Live `browserControl.cursorOverlayEnabled` (default on, requires browser control)
adds `cursorOverlayEnabled: true` to each relayed command; absent means off. The
desktop then draws a fake cursor and action effects in the controlled page, never
in agent screenshots, snapshots or reads. When it (or browser control) turns off,
`syncPolicies()` sends `{type:'browser-cursor-policy', enabled:false}` once to every
desktop socket so drawn cursors go away between commands. See `spa/shell.md`.

Site approval: with live `browserControl.navigationApprovalEnabled` (default on,
requires browser control) the desktop asks before an agent-driven top-level load
reaches a new root domain. `browserApprovalSite(url)` in
`llm-tools/browser-navigation-approval.ts` maps hosts to eTLD+1 with `tldts`
(private suffixes on, so `user.github.io` stays whole); non-http(s), `localhost`,
`*.localhost`, 127/8 and `::1` never ask, other IPs match exactly.
`BrowserNavigationApprovals(dataDir)` keeps "Allow once" sites per
[workspaceId, processId] in memory (dropped on process delete) and "Always allow"
sites in global `<dataDir>/browser-approved-sites.json`, listed and removable in
Admin → Browser (the SERVER setting `browser.approvedSites` over SettingService; removing the key restores the defaults). A missing file reads as `DEFAULT_BROWSER_APPROVED_SITES` (major
sign-in roots such as `microsoftonline.com`, `google.com`, `github.com`; no
shared-hosting roots), so the first edit saves the defaults with it and removed
defaults stay removed. While a prompt waits, the conversation's pending actions pause
their 60s timers; Deny fails them with `user denied access to <site>`.

### Kusto tools

`execute_kusto_query` takes `clusterUrl`, `database`, and `query` and returns
`success`, JSON-safe `columns` and `rows`, `rowCount` before truncation, and
`truncated`, without canvas persistence or update events. It uses the host-owned
client factory and the query-only contract and result limits described in
[Canvas](spa/canvas.md#kusto-canvases). Live host disablement rejects even mock
queries. The registry marks this tool read-only and scriptable; owner scripts
retain per-workspace enablement and unattended approval denial.

`execute_kusto_command` takes `clusterUrl`, `database`, and dotted `command`
text. Its separate host-owned `executeMgmt` contract returns the same bounded
result without canvas writes. The shared approval gate requires fresh foreground
approval; unattended scripts and calls without an approval channel are denied
before SDK dispatch. The tool is outside the read-only canvas script allowlist.
Invocation cancellation, live disablement and credential/configuration checks
apply to both execution tools. Commands have no mock path or automatic retry.

`kusto_query` runs the same query helper as `execute_kusto_query` (live
disablement and invocation cancellation included) through `runKustoCanvas`,
persisting an interactive `type: 'kusto'` canvas. A cancelled turn writes no late
result or abort error into the canvas. Omit `canvasId` to create (default title
`Kusto Query`), or pass an existing Kusto canvas to update. Returns column schema,
a capped row sample (`KUSTO_QUERY_ROW_SAMPLE`), total row count, truncation state,
and a `canvas://<id>` embed link. The Run route shares this persistence service.
All three tools are gated by `kusto.enabled`, independently of optional canvas host
and tool-script flags. Only `execute_kusto_query` is allowed in read-only canvas
script manifests.

### system_one

Exposes the Decision API to the chat model. Args are `sources` (1–8 refs) plus
`questions` (same shape as `DecisionRequest.questions`). Refs: `{ tool, nth?, turn? }`
(`nth` -1 = latest settled call, 1 = first; `turn: 'current' | 'any'`, default `any`),
`{ last: 1..5 }` (last N completed results), `{ file, lines? }` (workspace-root confined via
realpath), `{ text }` (≤ 4 KB). Tool names match case-insensitively with any `mcp__<server>__`
prefix dropped. `system-one/source-resolver.ts` resolves refs against a per-process
`ToolCallLedger` (`executors/tool-call-ledger.ts`: live `timelineBuffer` for the current turn +
stored turns, folded by `toolCall.id`, live wins, nested calls skipped, own call excluded via
`invocation.toolCallId`), trims each source head+tail to 64 KB, and joins labeled
`### [n] …` sections into `state` (200 KB cap). It then calls the shared `DecisionService` with
`backend: 'copilot'` and model `gpt-6-luna` whatever the chat provider. Returns compact JSON `{ answers, sources, model,
durationMs }`; errors return `{ error, message, source? }` (`SOURCE_NOT_FOUND`, `SOURCE_PENDING`,
`SOURCE_FAILED`, `SOURCE_OUTSIDE_WORKSPACE`, `SOURCE_UNSUPPORTED`, `STATE_TOO_LARGE`, or a
passed-through `DECISION_*` code) instead of throwing. Provider failures retain their
stable transport category in error `details`; decision readiness uses the explicit
transform capability. Direct transport policy lives in [SDK wrapper](sdk-wrapper.md). The server builds one `DecisionService`
in `server/index.ts` and shares it with the decision route and executors via
`runtime.getDecisionService`; `ChatBaseExecutor.buildSystemOneDeps` binds the ledger to the
process. Offered to all chat providers (ask, autopilot, Ralph, follow-ups) by
`buildSystemOneToolsAddon`, gated live by the `LLMToolSystemOne.enabled` admin flag
(default on; explicit `false` hides it) and per-repo `disabledLlmTools`.

The Copilot backend permits one output-repair inference by default. Internal callers
set server-owned `DecisionContext.allowOutputRepair: false` for a single inference;
malformed output then fails with `DECISION_INVALID_OUTPUT`. The policy is per invocation,
not a backend setting or request-body field; routes and `system_one` keep the default.

### run_tool_script

The model writes the body of an async JavaScript function that calls CoC tools as
`await tools.<name>(args)`; only `{ result, logs, calls, callCount }` returns to context (a
throw returns `isError` with `{ error: { name, message, code? }, logs, calls, callCount }`).
`run-tool-script-tool.ts` adapts the provider-neutral engine `runToolScript()` in
`coc/src/agents/llm-tools/tool-script-runner.ts`: the script runs in a `worker_threads`
worker (eval'd source string, fresh `vm` context with `tools`, `console`, `ToolCallError`, no
`require`/`process`/`fetch`/timers, 256 MB heap cap). Each call is proxied to the parent, which
enforces 50 calls per script, 4 in flight (FIFO), and nesting depth 3 (`tools.run_tool_script`
starts a child runner with its own budget, counting 1 against the parent), then runs the call
through `CocToolRuntime.callTool` with the inner `toolCallId` and the run's abort signal.
Results are JSON-parsed when valid, otherwise strings; images are counted in `calls[].images`,
not passed in. Errors throw `ToolCallError` with `code` `TOOL_ERROR`, `UNKNOWN_TOOL`,
`CALL_LIMIT`, `DEPTH_LIMIT` or `ABORTED`; an unserializable return is `UNSERIALIZABLE_RESULT`.
There is no timeout or output cap: a run ends on return/throw or when the invocation signal or
the turn signal aborts, which terminates the worker, aborts in-flight inner calls and child
runners, and reports open inner calls as `tool-failed` `aborted`. The worker is always terminated.

Background callers can supply JSON `state` (parsed in the VM's realm) and opt into
`requireJsonResult`. Strict results are encoded before leaving the worker, rejecting
non-finite numbers, undefined values, sparse arrays, cycles, accessors and non-JSON
objects without invoking serialization hooks. Chat callers retain normal JSON conversion;
state and strict mode apply only to the run receiving those options.

The `allowNestedScripts` policy is inherited by child runners: false rejects synthetic
`run_tool_script` calls with `ToolCallError` before starting a child, even when the
runtime contains a handler for that name. Its SDK default is true for chat.
Owner-bound canvas scripts (`runScriptWithOwnerTools`) always turn it off.

Inner calls emit `ToolEvent`s with `parentToolCallId` = the script's call id through
`onNestedToolEvent`, bound to `BaseExecutor.buildNestedToolEventHandler(processId)`. That sink
feeds the normal tool-event handler; when the parent id is not on the timeline (Claude/Codex
bridge ids) it maps to the newest running `run_tool_script` row, once per script.
`ToolCallLedger` skips nested calls, so `system_one` refs see only the script call. The SPA
card shows `code` as a Script block and pretty-prints the JSON result. Gated live by
`features.toolScripting` (default on; explicit `false` turns it off), enabled by default per repo, and left out for
Codex chats (`includeToolScripting: false`; Codex code mode already has `functions.exec`),
browser-only bundles and read-only review turns.

**MCP access (`mcp-script-tools.ts`).** `McpScriptScope` owns CoC's own MCP clients for one
turn or one non-chat run: built from resolved `mcpServers` (disabled entries dropped),
`serverNames()` reads config only, a server's client connects lazily on first use (15s
timeout, failed connects are retried), its tool list is cached per client, and `close()`
closes every client and kills stdio children. Stdio inherits `process.env` plus the
server's `env`; HTTP/SSE send static headers, or a still-valid Bearer token from
`readMcpServerAccessToken()` (read-only; the token never appears in `McpServerAuthInfo`)
when no `Authorization` header is configured. Scripts cannot sign in, refresh tokens or
use provider-native Entra/Teams authentication. A 401 maps to `auth-required: <server>`;
other failures are `unknown-server`, `unknown-tool`, `tool-not-allowed` (config `tools`
allowlist or the scope's `isToolAllowed`) and tool `isError` text. `createMcpScriptTools()`
exposes the scope as `mcp_list_tools({ server })` and `mcp_call({ server, tool, args })`;
results are `structuredContent` JSON or joined text content. When
`isToolScriptingMcpEnabled()` holds (both `features.toolScripting` and
`features.toolScriptingMcp` default on; explicit `false` on either disables access),
`buildChatTurnContext` resolves the turn workspace's servers with
`resolveChatMcpServersForWorkspace` (`workingDirectory` is the root fallback) and
`buildChatToolBundle` opens one scope per turn when it has servers: the pair is added only to
the script runtime (never the model's direct tools), the `run_tool_script` description lists the
server names, the turn signal's abort closes the scope, and `ChatTurnContext.dispose()` closes it.
Flag off or `mcpServers: {}` adds nothing. The pair goes through the turn's LLM-tool approval gate
(`gateMcpTools`): `DEFAULT_APPROVAL_REQUIRED_LLM_TOOLS` is empty, so `mcp_call`
approval defaults off in unset preferences and Repo Settings. Explicit per-repo
`approvalRequiredLlmTools` choices still gate inner calls; stored `mcp_call` opt-outs
remain valid. The `llm-tools-config` PUT uses `toApprovalPreferences()` and GET uses
`readApprovalRequiredLlmTools()` to return the effective list. Unattended runs deny
approval-required calls; default and opted-out calls can run. `mcp_list_tools` is never gated. Tool filters: the config `tools`
allowlist (per-repo `enabledMcpTools`, the source of Codex `enabled_tools`) applies as is, and the
scope's `isToolAllowed` comes from `createExcludedMcpToolFilter()` over the turn's disabled LLM
tools, `excludeTools` and provider `excludedTools`, matching `<server>-<tool>`,
`mcp__<server>__<tool>` and `<server>/<tool>`. Filtered tools are hidden from `mcp_list_tools`
and fail with `tool-not-allowed`; excluding `mcp_call` itself drops it from the script runtime
and description. Non-chat surfaces (canvas `host.runScript`) go through
`withOwnerToolRuntime`: the owner context is built unattended with the owner chat's
`workingDirectory`, the bundle returns the gated pair as `scriptMcpTools` (also for owners whose
turns omit `run_tool_script`, e.g. Codex), the runner appends it to the top-level runtime outside
`allowTools`, and `context.dispose()` closes the scope after the one run.
Installed extensions use the same owner seam for direct catalog and handler operations,
with complete results and internal SDK-backed MCP transport. Their executable catalog
and access restrictions are defined in [extension tools](spa/canvas.md#extension-tools).

### add_project_repo

Orchestrator-only (`executors/chat-turn-context-builder.ts`, when
`runtime.projectMembership` is set); the project id is bound by the server. It
resolves `workspaceId` with `send_message`'s `resolveCreateTarget` (local id or repo
name; remote repos are rejected) and calls `addMember` on the `RepoGroupMembership`
that `registerRepoGroupRoutes` returns. That shares ProjectService `UpdateProject`'s
save, broadcast and chat-reconcile path, so `updateRepoGroup` validates the member
(registered, not a group); `addMember` rejects existing members. It returns the
resolved member list. It only adds members: no removal, no new repo registration.

## Supporting Modules

| File | Description |
|------|-------------|
| `diff-line-mapper.ts` | Parses unified diff output and maps source-file line numbers to rendered diff-line indices. |
| `llm-tool-registry.ts` | Central user-toggleable tool list (above). |
| `index.ts` | Barrel re-exporting all factories, mapper, and registry. |

## Chat Tool Assembly

`chat-tool-builder.ts` assembles the common chat tool bundle: collect the factories applicable
to the current mode, apply `applyLlmToolPreferences()` from `prompt-builder.ts` (effective
disabled list plus context exclusions), then `applyLlmToolApprovalGate()`. `run_tool_script` is
built last over that final list filtered by `isScriptableLlmTool`, so scripts reach only tools
the turn already offers with the same approval policy; the script tool is itself gateable. Its
callable list excludes mode-specific tools such as `create_pull_request`, keeping the tool block
identical across ask, autopilot and follow-ups.

`ChatTurnContextInput.unattendedScript` propagates to the tool bundle, omits
ask-user construction and sets the approval gate's `denyApprovals` policy. Gated
handlers return a denied result before consulting interactive wiring or saved
session approvals. The script engine turns
that result into `ToolCallError`, including for gated tools called by nested scripts.
Ungated tools and workspace preferences retain their normal behavior. The gate
always wraps `execute_kusto_command` independently of approval preferences. It
denies without an interactive approval channel and ignores saved session grants.
Each command uses a snapshot of the arguments shown in its approval prompt;
session approval authorizes only that call. Cancellation before dispatch prevents
execution. Other tools retain their preference-based approval policies.

A project orchestrator (`metadata.orchestrator`, a read-only Ask chat that a
repo group records as its project chat (`Project.project_chat_id`); see `executors/orchestrator-profile.ts`)
is read-only by tool removal: `buildChatTurnContext` adds provider write, shell and
sub-agent built-ins to `excludedTools` (Copilot excludes them; Claude passes them as
`disallowedTools`; Codex has no per-tool switch and relies on the read-only prompt),
drops `browser`, `create_pull_request`, `cron`, `pad_set`, canvas actions, Kusto
commands, `mcp_call` and `run_tool_script`, skips extension session tools, and adds
`project_threads`, `update_project_instructions` and `add_project_repo` (see
[add_project_repo](#add_project_repo)) plus orchestrator guidance (omit `workspaceId` and
`server`; pass `server` only when the user asks for another machine; on a failed start ask the
user rather than retry elsewhere). Orchestrator guidance is the read-only policy on every turn, including provider handoffs: the generic Ask-mode directive is skipped in both the prompt and the displayed transcript. Implementation requests route through `send_message`, not a mode switch. Its turns keep their model but always run at
that model's lowest reasoning effort (`resolveChatTurnPolicy` `lowestEffort`; a model
with no known levels runs at its own default), whatever the composer sends. Its
composer and the Project settings orchestrator row show `ORCHESTRATOR_EFFORT_NOTE`
instead of an effort choice (tiers there only pick the model). In create mode, `send_message`
from an orchestrator starts the thread through `runtime.projectThreads.start` →
`RemoteProjectChats.startThread` in a fresh project-owned sandbox (link `parentProcessId` =
the orchestrator). The configured `runOn` host wins, or local is used when unset; explicit
`server` and `repos` select a host and repositories. Other `workspaceId` targets and Ralph
are rejected, and an unavailable or failed sandbox never falls back to in-place creation.
Follow-ups retain their existing workspace routing. The project context names the `runOn` server. `project_threads` lists what the project Threads tab
shows: every chat in the project workspace (any depth, except the orchestrator,
with `startedBy`) and the project's sandbox links and their child chats. Open
threads come back in full; resolved ones (Threads tab rule: cancelled, or
done/failed with no activity since the thread mark or the project's `adoptedAt`)
as `resolvedCount`, listed with `include_resolved` and paged by `offset`/`limit`.
It reads only unarchived chats (`archived: false`) and reports `archivedCount` from two
index-only counts (all minus unarchived), so archived threads cost nothing per call.

Current-status and completion claims use same-turn reads; older uncertain PR/CI or
in-progress details are omitted or labeled historical/unverified. Available read
tools preclude claims of no visibility; failed reads report the specific failure.
Non-status answers stay short without unnecessary live queries.

### Resolved-thread archiver

The resolved-thread archiver (`workspaces/resolved-thread-archiver.ts`) archives —
never deletes — project chats resolved longer than `chat.resolvedThreadArchive.days`
(default 30), measured from the Resolve mark or, without one, the last activity. It runs
one minute after start and then daily (`project-threads:archive-resolved:*` scheduler
jobs), reading pages of 100 unarchived terminal chats with activity before the cutoff and
archiving each page before the next. It keeps open threads, running/queued chats and
chats in the queue, the orchestrator, pinned, bot-controlled and waiting-on-user chats (open questions or decisions),
and any chat with a `pull_request_chat_bindings` row (PR state is not stored, so any bound
PR counts as open). Sandbox threads are swept separately by the sandbox idle sweep.

### Owner scripts and tool guidance

Canvas `host.runScript` uses the `runOwnerScript` chain (`MultiRepoQueueRouter` →
owning `CLITaskExecutor` bridge → `ExecutorRegistry` → `ChatBaseExecutor`): any chat owner in
the requested workspace (else `OwnerScriptUnavailableError`), the owner's tools
narrowed to an `allowTools` list, nested scripts off, through
`withOwnerToolRuntime` in `executors/owner-script-runner.ts`.
The owner's current active provider (fallback: executor provider) controls Codex
nested-script omission. It opens no provider session and passes no provider approval callback.

Provider-native/MCP shell handlers are outside the existing `CocToolRuntime`
contract. Calls to unavailable tools raise catchable `ToolCallError`; model calls
never emulate them. Callers recheck live flags and owner/job eligibility around
execution, and abort assembly and running tools on revocation.

Some addons emit a prompt `suffix` wrapped in a named XML-style tag via `tagGuidanceSuffix()`
from `prompt-tags.ts`, so aggregated `toolGuidance` is self-delimiting. Most addons emit
an empty suffix: ordinary follow-up, `ask_user`, and canvas guidance lives in the tool's
`description` and JSON schema. Opted-in Sentinel suggestions add compact behavioral guidance.
`tagGuidanceSuffix` includes the leading blank-line separator `applyLlmToolPreferences` relies
on; the standalone `tagBlock()` helper wraps non-suffix blocks such as the `<citing_rule>`
source-location directive. Disabling a tool drops its whole tagged block with it.

## Provider Parity (Copilot / Codex / Claude)

The assembled `Tool<any>[]` bundle is passed to every provider via `SendMessageOptions.tools`.
Every provider (Copilot, Codex, Claude, ACP agents) consumes the **same already-filtered array**
through the agent providers' provider-neutral MCP bridge (`CocToolRuntime` + `CocToolBridgeServer`
+ the `coc-llm-tools-mcp` stdio bridge). The runtime calls the same in-process handler
closures, so workspace/process context and blocking calls (approvals, `sensitive-input`) survive the bridge. Providers
opt in based on `options.tools`; no executor changes are needed. See
[sdk-wrapper.md](sdk-wrapper.md) → *CoC LLM Tools over MCP*.

## Key Patterns

- **Per-invocation:** every AI call gets fresh tools; browser selection/snapshot data is shared only within its workspace/process.
- **Pre-binding:** tools like `add_diff_comment` pre-bind workspace/commit context at creation.
- **Posted questions:** `ask_user` returns at once; its answer wakes the chat later. Only
  approvals and `sensitive-input` return a Promise resolved externally by the SPA. A
  needs-context response is not a skip — the result tells the AI to explain the missing context
  and re-ask if still needed. `ask-user-answer-validation.ts` validates and normalizes a
  whole answer batch before live settlement or durable resume-record construction.
  Wire-shape errors stay in `turn-actions-ops.ts`; live guidance and durable prose
  formatting stay in their adapters. Sensitive answers carry only redacted receipts.
- **Mode-invariant registration:** `ask_user` is registered for both `ask` and `autopilot`
  chats, gated only on the global `chat.askUser.enabled` config. The tool block is serialized
  before `system` and `messages`, so a per-mode difference would invalidate the whole
  conversation's prefix cache when the user toggles the mode pill on a follow-up (follow-ups
  resume the stored SDK session). `ChatBaseExecutor.buildAskUserWiring()` is the single
  construction point for ask, autopilot, and follow-up turns.
- **Interactivity, not mode:** `AskUserToolDeps.isInteractive` is evaluated at call time, so the
  schema stays constant. `FollowUpExecutor` allows human turns and handed-off jobs — a
  machine-triggered turn (cron / wakeup / trigger) without a messaging job origin has nobody
  to answer, so the handler resolves
  on the same tick with `{ skipped: true, reason: 'unavailable', guidance }` per question instead
  of posting a card nobody will answer.
  `ExecutorRegistry.getAskUserHandles()` searches the chat, follow-up, and autopilot executors.
- **Messaging question relay:** `emitQuestions(payloads, control?)` receives an
  `AskUserEmitControl` (per-question `isPending`/`waitFor`/`answer`/`skip`/`resolveUnavailable`,
  `onCancelAll`) only for a blocking batch; a posted batch has none and the relay hub builds its
  own collector that submits the whole batch through the bridge. After the dashboard emit, `buildAskUserWiring` hands non-approval questions to
  the late-bound `getAskUserQuestionRelay` runtime capability when the turn supplies
  `questionRelayRequestId` — Ask/sentinel first turns (`payload.relayRequestId ?? task.id`) and
  Ask/sentinel follow-ups carrying `FollowUpTurnOptions.relayRequestId` — or the process has
  `metadata.messagingOrigin`. Handed-off jobs use that durable origin on every turn in every
  mode, with the question batch id as fallback request id. Teams origins include the original
  `threadId` when known. Disconnected job questions stay in the dashboard without reconnect
  re-posting. Dashboard jobs without an origin and approvals stay dashboard-only; registration
  never varies. Ordinary reply parsing and free-text fallback are owned by the
  [server messaging relay](server-architecture.md#messaging-ask_user-question-relay).
- **Ralph grill exception:** the grill terminal round strips `ask_user` from the already-built
  array to end the questioning phase. It is the one path that mutates the tool block mid-turn.
  Because it runs after the system message is assembled, the Codex discovery block below can
  outlive the tool for that single round.
- **Codex discovery block:** Codex models in `code_mode_only` (e.g. `gpt-5.6-sol`) see no bare
  top-level `ask_user`; CoC's MCP tools are deferred behind `functions.exec` under the
  `mcp__coc_llm_tools__` prefix. `buildCodexAskUserDiscoveryBlock()`
  (`chat-turn-system-message.ts`) appends a `<codex-ask-user-discovery>` block, after the tool
  guidance, mapping the bare name to `tools.mcp__coc_llm_tools__ask_user(...)` and separating it
  from the Codex built-in `request_user_input` (whose Plan-mode restriction does not apply).
  It is Codex-only and gated on `askUserAvailable`, derived from the *filtered* `ctx.tools` via
  `ChatBaseExecutor.askUserSurvivedFiltering()`, so a workspace that disabled the tool receives
  neither the tool nor the claim. It is discovery-only — behavior stays in the tool description.
- **Ask-user answer routing:** resolvers live in each bridge's own `ExecutorRegistry`, but
  `pendingAskUser` is persisted in the single shared `ProcessStore`, so a foreign repo's bridge
  sees a matching batch with absent handles. `MultiRepoQueueRouter` therefore addresses the
  owning bridge directly (root from `proc.workingDirectory`, else `metadata.workspaceId` →
  workspace `rootPath`; unresolvable → `false` → 404) instead of scanning, and
  `CLITaskExecutor.ownsProcess()` refuses a batch whose working directory is provably under a
  different root. A missing bridge root or missing `proc.workingDirectory` still claims;
  subdirectories of the bridge root count as owned.
- **WebSocket broadcasting:** side-effect tools broadcast events for real-time SPA updates.
