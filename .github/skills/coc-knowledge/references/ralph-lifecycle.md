# Ralph — Session lifecycle

What happens after a session starts: resuming a stuck one, continuing a completed one,
submitting its commits as a PR, scheduled runs, and final-check automation. Creation is in
[ralph-launch.md](ralph-launch.md); the journal format is in [ralph.md](ralph.md).

### Delegated session results

`delegation/delegated-job-results.ts` consumes `ralphSessionComplete` for registered local
Sentinel delegations, keyed by child workspace/session rather than final process ID. Stable
`ralph:<workspaceId>:<sessionId>:terminal` identity preserves the first outcome. Clean terminal
completion and failures use the parent's existing review queue; `user-stopped` uses a passive
cancellation notice. Caps explicitly leave goal completion unconfirmed. Result data includes a
scoped final process summary, session API link and journal path; reviews retain authorization
and Sentinel dispatcher constraints.

Native grilling has an independent durable spec-ready receipt, never an iteration or whole-session
terminal result. Validated synthesis informs the parent and leaves feature work awaiting explicit
implementation approval. Start preserves the original job scope while a saved execution pointer
resolves a different local owner; remote execution keeps automatic delivery unavailable. Milestone
and final-result reviews have separate receipt and delivery state. See [ralph-launch.md](ralph-launch.md)
for goal readiness and admission recovery.

Startup recovery prefers the registered session's durable `completion` outcome, including
reason, final process and iteration count. Caps, missing signals, rejected admission and
final-check terminal publication require this independent record even when step metadata
writes fail. Outcome replay admits no further work. Explicit extension, new-loop,
awaiting-input and admitted resume transitions clear the record; rejected resume restores it.
Unavailable sessions retain their live failure and recover as unavailable children.

The queue bridge settles failed or cancelled execution iterations and admitted final-check/
format-repair tasks before returning their execution result. `iteration-failed` and
`final-check-failed` request result reviews; `user-stopped` requests a passive notice.
Persistence precedes publication; failed outcome writes withhold publication. Check metadata
is best effort after the independent outcome write. The first completion wins.

Late results cannot settle paused, stopped or newer iterations. Checker settlement requires
the current queued/running check's index, source iteration, loop and process identity; the
original task must match, or a repair must have its persisted attempt. Failed/cancelled
repairs bypass result parsing, including when follow-up execution saves failure without
throwing. Ordinary follow-ups, submit and grilling retain their own lifecycle. Interrupted
sessions remain resumable; completion grants no retry.

Queued execution-iteration, checker and format-repair cancellations settle through the registered
result recorder because these tasks never enter the executor. It persists `user-stopped` before
returning the passive notice and scans scoped queue history during startup. Only the next
unfinished iteration or current admitted queued/running check qualifies. Checks match index,
loop, source iteration and original task; repairs require the persisted attempt and checker
process. A complete iteration phase may still await its check. Live admitted tasks take
precedence over cancellation history; paused sessions, stale steps, grilling and submit stay silent.

Awaiting-input, format repair and continuing gap loops remain silent. Journals without a
completion record recover from clean/failed final checks, gap caps and terminal iteration caps.
Successful iteration-loop `phase=complete` alone cannot settle a session because final-check
admission follows it. Ambiguous admission crash windows remain pending; remote sessions use
a separate return boundary.

## Resume Routes

`packages/coc/src/server/routes/ralph-route-utils.ts` is shared by `/continue`, `/new-loop`,
and `/resume` for in-flight Ralph task scans, `additionalIterations` validation/defaults,
resume hard caps, and best-effort recovery of `workingDirectory`/`folderPath` from the latest
iteration process. Final-check gap-fix loops use the same additional-iteration resolver so
per-repo `maxRalphIterations` fallback stays consistent.
Sandbox-backed tasks also pass the shared execution-time workspace preparation gate;
saved iteration paths are rebound before dispatch (see [server execution](server-architecture.md#dispatch-and-shared-turn-flow)).

### Shared AI controls

`/resume` and `/continue` accept the same per-task AI controls as `/ralph-start` and
`/ralph-launch` — optional `provider`, `config.model`, `config.reasoningEffort`,
`config.effortTier`, `autoProviderRouting` — validated by the shared `parseRalphAiSelection`.
Explicit values apply only to the newly enqueued iteration. `resolveRalphContinuationAiSelection`
shares recovery policy across resume, continue, human input and new-loop: omitted controls inherit
prior AI selection, including Auto provenance; explicit providers or `autoProviderRouting: false`
override recovered Auto. Auto tiers
expand after provider selection rather than inheriting the last provider's concrete model/effort.
An explicit `effortTier` also suppresses recovered model/effort. SPA confirmation panels use
`ModalJobAiControls` with `resumeDefaults` and omit unchanged controls.

### Resume Stuck Executing Sessions

`AutomationService.RunAutomation` (`resume`)
(`routes/ralph-resume-routes.ts`) handles sessions stuck in `phase=executing` with no
in-flight task — typically the last iteration's task failed or was cancelled, or the server
crashed mid-loop.

Eligibility: `phase === 'executing'` AND `currentIteration < maxIterations` AND no
queued/running task for this `sessionId`. The endpoint appends a resume marker to
`progress.md` (`appendResumeMarker`) and enqueues iteration `currentIteration + 1` without
changing `maxIterations`. At the cap it returns 409 directing the user to `/continue`.

`RalphWorkflowPane` offers Resume when `phase === 'executing'` and the read route reports
`hasInFlightTask === false`. Gating on the server-computed in-flight signal rather than the
iteration counter covers a first-iteration cancellation (`currentIteration === 0`,
`iterations === []`) without falsely offering Resume on a freshly launched session; the
`=== false` check keeps Resume hidden when an older/remote server omits the field.
`coc-client` exposes `resumeRalphSession()`.

### Await Human Input

A valid `RALPH_NEEDS_INPUT` result from an iteration or final-check gap-fix iteration sets
`phase='awaiting-input'`, persists `pendingInput` in `session.json`, and queues nothing. The
session holds no queue slot or live provider session and waits indefinitely across server
restarts. Journal-only recovery does not create a pending request because the question
payload must come from the response block.

`AutomationService.RunAutomation` (`input`)
(`routes/ralph-input-routes.ts`) accepts index-aligned `answers[]`, an optional `note`, and
the shared optional AI controls. It returns 409 unless the session is awaiting input,
including duplicate submissions. A successful submit appends `## Human input` to
`progress.md`, stores the input in `humanInputs[]`, clears `pendingInput`, restores
`phase='executing'`, and queues iteration `currentIteration + 1`. Provider/model fallback
matches `/resume`, and the fresh iteration prompt includes the submitted human answers.
If the journal append fails, submission returns an error and leaves the request awaiting
input. If enqueue fails after the answer is saved, `/resume` carries the saved answers
into its fresh iteration prompt.
`coc-client` exposes `submitRalphInput()`.

`AutomationService.RunAutomation` (`stop`) accepts only an
awaiting-input session. It clears the pending request and completes the session with
`terminalReason='USER_STOPPED'`, then broadcasts `ralph-session-complete` with reason
`user-stopped`. The session remains eligible for Submit PR. `coc-client` exposes
`stopRalphSession()`.

`RalphWorkflowPane` places an Awaiting input node after the asking iteration. It renders the
agent context, question controls, a recommendation-fill action, an optional note, Submit,
and Stop session. The session row carries a waiting marker. Repo attention reads the
persisted count of `phase='awaiting-input'` sessions via
`AutomationService.ListAutomations` `ralph` (`awaiting_input_only`); the server broadcasts
`ralph-session-changed` on session-record writes, so local and remote clone badges
refresh on pause, answer, or Stop. `ReposContext` keeps that count separate from
process unseen counts and combines them only for badge presentation; initial load
and clone reconnect fetch persisted state. The asking process mirrors
`metadata.ralph.phase` so history grouping preserves the marker; submitting resets
it to `executing`, and stopping sets it to `complete`.

### Continue a Completed Session

`AutomationService.RunAutomation` (`continue`)
(`routes/ralph-continue-routes.ts`) extends a completed session (`terminalReason`
`CAP_REACHED` or `NO_SIGNAL`) by `additionalIterations` and enqueues iteration
`currentIteration + 1` on the same `sessionId`. `coc-client` exposes
`continueRalphSession()` taking a `RalphContinueRequest`.

### Submit Session Commits as a PR

`AutomationService.RunAutomation` (`submit_pr`)
(`routes/ralph-submit-routes.ts`) publishes a completed session's commits as a GitHub pull
request by enqueuing an autopilot submit job attached to the session (same attached-job
pattern as final-check). No request body. Allowed for ANY `phase === 'complete'` session
regardless of `terminalReason`; 409 when not complete, when a Ralph task for the session is
in flight (`findInFlightRalphTask`), or when a prior submit is `queued`/`running`; 404 for an
unknown session. Repeat submits after a terminal submit increment `submitIndex`. Response:
`{ submitted: true, sessionId, taskId, submitIndex }`.

Each submit persists a portable `RalphSubmitRecord` (`submitIndex`, `taskId`, `processId`,
`startedAt`, `completedAt`, `status` `queued|running|completed|failed`, `prUrl`, `prNumber`,
`commitShas`, `error`) into `submits[]` via `RalphSessionStore.upsertSubmitRecord(...)`;
records without `submits` parse fine.

Task construction and guards live in `server/ralph/enqueue-submit.ts` (mirrors
`enqueue-final-check.ts`): `buildSubmitTaskPayload` enqueues a `mode='ralph'` chat with
`context.ralph.submit = { kind: 'submit-pr', submitIndex }` and taskGroup role `submit-pr`,
deliberately carrying no provider/model selection so workspace defaults apply. The prompt
comes from the portable `buildRalphSubmitPrompt` (`submit-prompt.ts`): determine commits via
the closed range `baselineSha..endSha` when both bounds exist, listing `excludeShas` (the
commits earlier submits already sent) to omit; via `baselineSha..HEAD` with an
unverified-upper-bound caution when only the baseline exists; else a startedAt/completedAt
time window cross-checked against `progress.md`. `deriveSubmitCommitRange`
(`enqueue-submit.ts`) derives `endSha` from the last completed iteration's `headSha` and
`excludeShas` from the union of `submits[*].commitShas`. Whole-session scope including
gap-fix loops; prefer the
`create_pull_request` tool with a nonempty explicit SHA array, oldest first; authorized CLI/API fallback uses the same selected commits in an isolated worktree after checking for existing PRs; PR title/body from
the goal plus a journal summary, auto-merge on, not draft; never resolve cherry-pick
conflicts (the tool aborts); end with a `RALPH_SUBMIT_RESULT` JSON block
`{ status: 'submitted'|'failed', prUrl?, prNumber?, commitShas?, error? }`.

On completion the queue bridge routes `context.ralph.submit` to `handleSubmitCompletion` →
`server/ralph/orchestrate-submit.ts` (`orchestrateSubmitCompletion`), which records the
`processId`, parses the response with the tolerant portable `parseRalphSubmitResult`
(`submit-result-parser.ts`, modeled on `parseFinalCheckResult`), and updates the record:
`submitted` → `completed` with `prUrl`/`prNumber`/`commitShas`; `failed` → `failed` with the
agent's `error`; missing or malformed block → `failed` with `error: 'unparseable'`.
`completedAt` is set on terminal updates and `upsertSubmitRecord` preserves the original
`startedAt`. A submit completion never enqueues further work. Server code never switches git
branches — the only branch manipulation happens inside the submit skill's script.

`coc-client` exposes `workspaces.submitRalphPr(workspaceId, sessionId)` (contract in
`src/contracts/workspaces.ts`, implementation in `src/domains/workspaces.ts`): an empty-body
POST returning `RalphSubmitPrResponse`. Its `RalphSessionRecord` mirrors `baselineSha?` and
`submits?`.

`RalphWorkflowPane` shows a one-click `Submit PR` action for any complete session, disabled
while a submit is `queued`/`running` or a request is in flight, with inline errors for
rejected requests. Each record renders a `RalphSubmitNode` after all iteration/final-check
timeline items in `submitIndex` order: completed nodes link `prUrl`, failed nodes show
`error`, and a node with a `processId` opens the submit chat. `useRalphSessionView` keeps
polling a complete session while a submit is `queued`/`running`.

## Scheduled Ralph Runs

Prompt schedules with `mode='ralph'` seed a repo-scoped session before enqueueing the first
iteration. The queued task carries `context.scheduleId`, `context.scheduleRunId`, and
`context.ralph.sessionId`; continuation, final-check, and gap-fix tasks preserve the schedule
context so the originating run stays active for the whole session.

The queue bridge exposes an internal `ralphSessionComplete` callback alongside the dashboard
WebSocket event. `ScheduleExecutor` uses it to finalize scheduled runs only at a terminal
reason: queue failures, missing signals and terminal iteration/final-check failure reasons
mark the run failed; clean, capped, user-stopped, or normal terminal reasons complete it. An awaiting-input session
emits no completion event, so its scheduled run stays active until the user submits or stops.

## Final Check Automation

`orchestrateFinalCheck(...)` (`server/ralph/orchestrate-final-check.ts`) applies the portable
intents from `decideRalphFinalCheckActions(...)`: append the final-check result to
`progress.md`, read the session once, and persist a `RalphFinalCheckRecord` with shared base
fields (`loopIndex`, `sourceIteration`, `taskId`, `processId`, `startedAt`, `completedAt`)
plus outcome-specific metadata. The queue bridge likewise applies
`decideRalphIterationActions(...)` intents for recording iterations, queueing
continuations/final checks, and broadcasting terminal completion. CoC remains the only owner
of queue payloads, process metadata, repo-scoped paths, WebSocket events, and filesystem
writes.

`decideRalphIterationActions(...)` derives an effective signal: when the response text carries
no inline `RALPH_*` token, it recovers intent from the journal section the agent wrote for the
current iteration. `orchestrate-iteration` supplies it via `recentProgressSections`
(`iteration`, `signal`, `body`), which always includes the current iteration's section, not
just the trailing `-3` window. The recovered signal drives control flow and is recorded to
`session.json`/`progress.md`, so a dropped `RALPH_COMPLETE` still enqueues final-check and a
dropped `RALPH_NEXT` still continues the loop. An inline token stays authoritative when
present, even if it disagrees with the journal; `NO_SIGNAL` is terminal only when neither
source carries a signal.

All three Ralph task kinds — iteration, final-check, PR-submit — ride the same `RalphExecutor`
and are told apart by `getRalphTaskKind(ctx)` (`server/ralph/task-kind.ts`), which reads
`context.ralph` and returns `'iteration' | 'final-check' | 'submit'`. The executor rebuilds the
user prompt from `buildRalphIterationPrompt` for `'iteration'` only; final-check and submit
prompts are built at enqueue time and pass through verbatim with no context-map pointer. Repo
instructions are `'ask'` for final-check and `'ralph'` for the other two — submit needs write
access to push the branch and open the PR. `agentMode` is `'autopilot'` for every kind. The
queue bridge routes completions off the same helper.

`RalphExecutor` excludes the blocking `ask_user` tool for every Ralph task kind regardless
of workspace `askUser.enabled`. Only iteration tasks, including gap-fix iterations, may use
the response-level `RALPH_NEEDS_INPUT` protocol. Final-check and submit parsers treat that
marker as an unparseable result. The separate grill phase keeps its ask-user behavior.

Final-check tasks are queued as Ralph chat tasks with autopilot capability, but
`RalphExecutor` switches to validation-only system instructions when `context.ralph.finalCheck`
is present: inspection and read-only validation commands are allowed, file edits/commits/
state-changing tools are forbidden, and the response must be a `RALPH_FINAL_CHECK_RESULT`
rather than `RALPH_NEXT`/`RALPH_COMPLETE`.

Ralph-owned follow-on tasks inherit the completed task's execution config across normal
iterations, final checks, and gap-fix loops. Explicit-provider tasks keep the selected model,
reasoning effort, and `afterEffortTier`. Auto-routed tasks with `afterEffortTier` keep the tier
but clear the completed task's concrete model and reasoning effort, allowing the lifecycle runner
to expand it after choosing the provider. Without a tier, explicit model/effort settings survive.

`tasks/auto-provider-routing.ts` owns the typed Auto-request policy. Queue request validation
parses external routing context; SQLite restore and Ralph recovery parse persisted context.
Internal queue, lifecycle and Ralph consumers use the typed marker without reparsing.

When a final check completes but its `RALPH_FINAL_CHECK_RESULT` block is unparseable or
internally contradictory, the session is not ended on the first failure. The decision layer
emits `requestFinalCheckRepair`, which persists `repairAttempted: true` on the check record and
then queues one follow-up turn carrying the same `processId` — so the checker's findings are
still in context — plus `context.ralph.finalCheck.repairTurn: true`. That flag is what makes the
follow-up path in `process-lifecycle-runner` fire `onRalphNext`; ordinary ralph-mode follow-ups
are not routed. The repair prompt asks only for the result block and forbids re-running
validation or calling tools. Exactly one repair per `checkIndex`: a second unparseable result,
or a failure to queue the repair, falls through to the ordinary failure path. Failed check
records omit `hasGaps`/`gapCount` — a check whose findings were never parsed knows nothing about
gaps, and writing zeros there would assert "no gaps" for a run that may have found many.

The parser accepts the result block either after a bare `RALPH_FINAL_CHECK_RESULT` marker line
or as any fenced ```json block whose `marker` field equals `RALPH_FINAL_CHECK_RESULT`.

Terminal paths broadcast `ralph-session-complete` with `reason`: `signal` (clean), `cap`,
`no-signal`, `iteration-failed`, `iteration-enqueue-failed`, `final-check-failed` (parse failure, after the repair attempt),
`final-check-enqueue-failed`,
`final-check-session-missing`, `final-check-gap-loop-start-failed`,
`final-check-gap-enqueue-failed`. A successful gap-fix enqueue broadcasts nothing because the
next loop continues the session.

The `RalphWorkflowPane` timeline surfaces `RalphFinalCheckRecord` entries as
`Final check #<checkIndex>` nodes placed after their `sourceIteration`, and labels the gap-fix
divider `Gap fix loop <N>` when a record reports `gapLoopStarted`/`gapLoopIndex`. This is
display only — it reads already-persisted `finalChecks` from the read route. The `coc-client`
`RalphFinalCheckStatus` contract includes the persisted `queued` state.
