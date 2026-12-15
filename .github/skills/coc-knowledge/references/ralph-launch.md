# Ralph — Launch paths

How a Ralph session gets created: direct goal launch, isolated worktree execution,
promoting an ask-mode chat, and the grilling phase that precedes execution. Journal format
and writer protocol are in [ralph.md](ralph.md); everything after the first iteration is in
[ralph-lifecycle.md](ralph-lifecycle.md).

## Direct Goal Launch

`AutomationService.CreateAutomation` `ralph` kind `launch` (`packages/coc/src/server/routes/ralph-launch-ops.ts`,
wired in `rpc/ralph-automations.ts`; the old `POST /api/ralph-launch` REST route is gone) starts
an execution-phase session from an already-written goal spec. The op is a thin adapter
over `launchRalphSession` (`packages/coc/src/server/ralph/ralph-launch-service.ts`), which
`send_message` mode `ralph` also uses via the `getLaunchRalph` runtime capability. The SPA
`shared/RalphLaunchDialog.tsx` serves both goal-file launches from Notes (read-only preview)
and direct-goal launches from New Chat (editable review prefilled from the composer,
carrying its workspace-scoped provider/model/reasoning-effort selection). The New Chat
direct-goal path sends goal text only: attachments and images block confirmation, no
grilling chat is enqueued, and the pasted goal is not saved as a note.

The dialog embeds `shared/RalphExecutionRepoSelector.tsx`, which lists registered local
workspaces plus online remote-CoC workspaces (remote load warnings do not block local
launches) and posts to the selected target server with that target's `workspaceId`.
`folderPath` is the goal spec's source/context folder; `workingDirectory` is an optional
explicit execution directory. Both are sent only when the target is the source
workspace/server; otherwise the multi-repo queue router resolves the execution root from
`workspaceId`. The route validates optional `provider` and `reasoningEffort` and carries
them, with optional `config.model`, onto the first queued Ralph task.

## Native Grilling and Start Approval

Composer Ralph interviews and `send_message` create mode with
`mode: "ralph", entryPoint: "grill"` share `buildRalphGrillingSubmission` and server-owned
`prepareRalphGrilling` admission. They queue Ask with the `grill-me` skill and a real
`context.ralph` grilling identity. Composer attachments, other skills and AI choices
remain intact. Omitting `entryPoint`, or choosing `"execute"`, preserves
direct iteration-1 launch. `entryPoint` is invalid for posts, cancellation and non-Ralph modes.
Native admission uses the existing disabled-by-default `ralph.enabled` flag; it adds no gate
and never enables config. Remote targets preflight CreateAutomation `ralph.capabilities` version 1 (old servers: the REST route, on a plain 404);
unsupported/offline targets fail without local fallback. Uncertain acceptance is reported
without relaunch. Target servers resolve their own paths, skills, preferences and Auto routing.

The server initializes the journal explicitly in `grilling` and persists repo-scoped
`ralph-sessions/<sessionId>/grilling.json` beside it. This small durable record owns interview
process identity, synthesis turn, canonical `notes/Plans/<sessionId>.goal.md` path, SHA-256 goal
revision and Start admission. Lifecycle completion validates a nonempty `## Goal` synthesis,
not merely a completed interview turn. Pending questions, new interview requests, invalid or
edited files clear readiness. Process reads project validated readiness and admitted execution
identity without restoring edited artifacts or launching work, including after restart without
any prior SPA visit. Native questions use existing AskUserInline answer/skip/need-context and
saved history; goal review uses RalphStartPanel and its explicit Confirm & Start.

CreateAutomation `ralph.interview` (`routes/ralph-start-ops.ts`) requires the current goal revision for managed interviews,
revalidates the artifact and records the reviewed goal before queue admission. A matching
workspace/server reuses the session. A different target reserves approval through source-owned
CreateAutomation `ralph.approval` (`routes/ralph-grilling-approval-ops.ts`), capability-checks the target, and launches reviewed
text with a stable `requestId` on that target's CreateAutomation `ralph.launch`. It then records the admitted
owner/session/process on the source. Source-machine paths never travel to another owner.
Durable admission plus existing process locks deduplicate retries and concurrent approval;
uncertain crash windows block a second child. Refresh restores the approved target/text and
admitted pointer, never implicit execution authority. Remote automatic result delivery remains
unavailable; this protocol adds no callbacks. Legacy direct launch and unmanaged Start behavior
retain their existing contracts.

Work Items can start a Ralph loop through
`WorkItemService.RunWorkItem` (the `/execute` handler) with `executionMode='ralph'`,
gated by `workItems.workflow.enabled` and limited to local-only `work-item` and `goal` items.
Local-only Goals default to Ralph when the mode is omitted; Work Items default to one-shot.
The executor initializes the repo-scoped journal, enqueues the first iteration with the
standard Ralph task shape, preserves top-level `payload.workItemId` for completion hooks, and
records `ralphSessionId`, content version, execution mode, skills, and AI settings in the
Work Item execution history.

## Worktree Execution Mode

Launches can opt into running inside an isolated per-run Git worktree so autonomous coding
never touches the workspace checkout. Gated by the disabled-by-default
`features.gitWorktreeExecution` flag; when off every path below is bypassed.

The opt-in travels as `worktree: { enabled: true, baseRef? }` on CreateAutomation `ralph.launch` and
`interview`, and the Work Item `execute` route with
`executionMode='ralph'`. `packages/coc/src/server/ralph/ralph-worktree-launch.ts`
(`createRalphLaunchWorktree` + `attachWorktreeToRalphSession`) flag-gates, resolves the
**target server's own** checkout root (`processStore.getWorkspaces().find(id).rootPath` — a
server always creates the worktree for its own repo; remoteness is a client routing concern
gated by the runtime capability flag), and calls `GitWorktreeService.createWorktree`
**before** `initSession`/enqueue, so a Git failure (bad `baseRef`, non-Git folder) aborts the
launch before any state changes. Default base is current `HEAD`; a supplied `baseRef` must
resolve locally. Uncommitted source changes are excluded and surfaced as a warning.

The resolved `WorktreeMetadata` persists as `RalphSessionRecord.worktree`, mirrored in
`ralph/portable` as the dependency-free `RalphWorktreeMetadata`. The first iteration is
enqueued with `payload.workingDirectory` set to the worktree path; the queue-executor bridge
threads that directory into later iterations and the final check. Resume/continue/new-loop
recover it via `recoverIterationPaths` in `ralph-route-utils.ts`, which **prefers**
`record.worktree.path` when `status === 'active'` so a stuck or extended session keeps running
in the worktree.

Cleanup is manual and non-destructive — the worktree is preserved after completion until
explicitly removed, and the generated branch is never deleted. See
[rest-api.md](rest-api.md#services) and [spa/git-and-prs.md](spa/git-and-prs.md).

## Promote Ask-Mode Chat to Ralph

CreateAutomation `ralph.promote` (`routes/ralph-promote-ops.ts`) converts a
completed ask-mode chat into a Ralph session in place. It:

1. Attaches a `grilling`-phase Ralph context to the existing process.
2. Persists typed `extraGuidance` as a `displayOnly: true` **user** turn so it renders as the
   user's own bubble just before the synthesized `## Goal` turn. `displayOnly` keeps it out of
   model replay history (`buildConversationHandoff`) — the same guidance is already in
   the synthesis prompt, so replay would double-count it. Best-effort: a failed append does
   not fail promotion, and empty guidance appends no turn.
3. Enqueues a synthesis follow-up with `mode=ask`, `context.skills=['grill-me']`,
   `context.ralph.phase='grilling'`, carrying `buildRalphSynthesisPrompt`
   (`server/ralph/synthesis-prompt.ts`).

The SPA offers this on eligible chats through `coc-client`'s `processes.promoteToRalph`.

### Grilling-Phase Prompt Injection

During the `grilling` phase, `chat-base-executor` prepends a directive to the **user
message** (never the system message) via `buildRalphGrillSuffix(...)`
(`server/executors/chat-base-executor.ts`). It carries the `ultra-ralph` grill-section
pointer, the `## Goal` machine contract, and — when an `AutoFolderContext` resolves — a
goal-file save-location directive pointing at `~/.coc/repos/<workspaceId>/notes/Plans/` with
a `*.goal.md` filename. This keeps goal files out of the repository working tree and lets the
Notes UI open them (`isGoalFile` detects `*.goal.md`). The bundled `grill-me` skill stays
host-agnostic: it defers to the host-supplied location and falls back to a
working-directory-relative `Plans/<area>/<feature>/` only when none is given.

Work Item Goal grilling passes `context.workItemGoalGrilling`, which makes
`buildRalphGrillSuffix(...)` omit the Notes directive and instruct the model to emit the final
`## Goal` spec in chat instead. When that grilling chat completes with the Work Items workflow
flag enabled, the queue completion hook extracts the final `## Goal` block and saves it on the
local-only Goal as the next AI-authored immutable content version, moving draft/planning Goals
to `readyToExecute`.
