# Dashboard SPA — Chat composer

The input area, its toolbars, attachments, and the provider/mode/effort/style selectors
shared with modal job dialogs. Rendering lives in
[chat-conversation.md](chat-conversation.md); run panes, group rows, and the chat list in
[chat.md](chat.md).

## Input area

Stacked layout: `RichTextInput` → toolbar → `ComposerMetaStrip`.

### RichTextInput paste

Ordinary paste inserts plain text via `execCommand('insertText')`, preserving undo. When the
clipboard carries a meaningful `text/html` flavor, `shared/pasteHtmlToMarkdown.ts` converts
it to markdown source first — a lean chat-specific turndown config (bold/italic/
strikethrough, headings, lists, links, inline and fenced code, blockquotes, GFM tables;
inline `<img>` dropped, script/style stripped). Trivial markup (converted markdown equals
the plain flavor modulo escapes and whitespace), absent HTML, or conversion failure falls
back to `text/plain`. Chained `onPaste` hooks (attachments, the >16 KB large-paste chip)
run first and veto via `preventDefault()`.

### RichTextInput focus

`RichTextInputHandle.focus()` focuses the editor and keeps a usable caret: a caret already in
the editor stays, else the last in-editor caret (saved on `selectionchange`/blur) is restored,
else the caret goes to the draft end. Disabled editors ignore it. Attach actions (Quick Ask
"📎 Attach" pill, turn "Attach as context", editor attach pills) add the chip, then call
`focus()`; callers must clear any page selection *before* that call, or they remove the caret.

### Large-paste panel snapshots

`useTextPaste` retains the full raw payload separately from truncated preview lines.
Both `ChatDetail` follow-up layouts pass that payload to `FollowUpInputArea`.
`PastePreview` accepts an optional panel opener; the composer supplies it only with
full content, a workspace owner, and a matching chat panel host. Opening captures
an immutable snapshot through `openUnifiedPasteTab`, using the host's panel scope
and the composer's workspace and attachment destination as concrete owner.
Replacement or dismissal preserves open snapshots; equal content shares the
sent-card tab identity. Panel storage and read-only rendering are covered in
[shell.md](shell.md).

### Initial-chat toolbar

`NewChatArea` / `InitialChatComposer` use `settingsLayout="responsive"`. At desktop
container widths the toolbar is `AgentSelectorChip` → `ModePillSelector` (Ask/Autopilot
plus a Workflow submenu) → model picker → `EffortPillSelector` or `EffortTierSelector` →
tool buttons (`/`, attach) → send. Below the `wide` tier (<700px via `useContainerWidth`)
it switches to compact layout, so the toolbar compacts before its chip row would wrap;
`settingsLayout="compact"` forces this for lens-sized surfaces.

Compact layout replaces the provider/mode/workflow/model/effort controls with one AI
settings chip labeled `provider · active mode/workflow · effort`, keeping attach, `/`, and
send visible. The chip opens a settings editor pairing provider and effort on one row and
mode/workflow on the next; the model picker renders only when effort-tier mode is inactive,
because in tier mode the tier supplies the model. The editor uses an anchored popover with
visible overflow so nested menus stay unclipped, falling back to a scrollable fixed bottom
sheet when the composer is too narrow.

Commit, PR, and Work Item review-chat empty states reuse `InitialChatComposer` in compact
layout, preserving slash commands, `/model`, prompt history, ghost-text autocomplete, file
and session-context attachments, with sends bound through `context.commitChat`,
`context.pullRequestChat`, or `context.workItemChat`.

### Workflow modes in the composer

Ralph is selected from the Workflow submenu. In the Activity tab the Ralph send control is
a split submit whose primary action is **Grill**, with **Start from goal…** opening an
editable direct-goal review dialog that posts to `/api/ralph-launch` without attachments.
Review-chat composers use the same grilling path but omit the split action so every send
stays bound to the review target.

`For Each` (`forEach.enabled`, internal value `for-each`) and `Map Reduce`
(`mapReduce.enabled`, `map-reduce`) appear in the Workflow submenu for initial chat only —
never in follow-up composers. Submitting either creates a normal persisted Ask-mode
**generation chat**, selects it in Activity detail, and stores
`payload.context.forEach.kind='generation'` or `payload.context.mapReduce.kind='generation'`
metadata carrying workspace, generation ID, child mode, original request, status, latest
valid structured plan, latest invalid-plan error, and eventual run linkage. Generation chats
use the normal provider/model/reasoning, slash-skill, prompt-history, session-context, and
attachment paths; follow-ups stay locked to the plan-generation system context through
persisted metadata.

`ChatDetail` passes `ForEachPlanReviewCard` / `MapReducePlanReviewCard` into
`ConversationArea` as post-conversation content, so review cards stay inside the
`activity-chat-conversation` scroll region above the composer. Each renders the persisted
latest valid plan, falls back to transcript scanning for newer assistant turns, keeps the
previous valid plan when a refinement emits invalid JSON (showing the error inline), offers
a structured editor plus Advanced JSON fallback, and approves through
`client.forEach.create/updatePlan/approve` or the `mapReduce` equivalents — never calling
child start/continue endpoints. Map Reduce adds editable `maxParallel` and
`reduceInstructions`. Run panes, group rows, and approval navigation live in
[chat.md](chat.md).

`Sentinel` (`sentinel.enabled`, internal value `sentinel`) is a workflow-category mode
available only from New Chat. The central mode registry supplies its shield icon and teal
accent. Server normalization recognizes it as a chat mode and maps its base instruction
profile to Ask so dispatcher turns stay read-only. Any number of Sentinel chats may exist
per workspace; New Chat submits them like any other mode.

### Sentinel target references

`SentinelTargetInput` is always on in initial and follow-up Sentinel composers. It
checks that the owning server advertises `sentinelTargetAutocompleteEnabled` and searches
`dashboard-discovery/topology` inventory, including cached offline rows and machines without
repositories. Discovery verifies durable health identity around live workspace/group reads;
owner/topology changes revoke results. Names, owner labels and routing endpoints stay separate.
Server drill-down requires an explicit server-only selection; groups retain their own IDs.

coc-client `sentinel-target-reference.ts` serializes versioned `#sentinel-targets/v1/` Markdown
links containing exact durable server and workspace/group IDs. `RichTextInput` paints them as
noneditable inline spans, retaining serialized offsets, native undo, a private clipboard flavor
and readable plain-text fallback. The text is the only reference state across draft restore,
queued/ordinary sends and editing; initial draft keys include the concrete owner selection.
Markdown code, headings, escaped hashes and URL fragments do not trigger discovery.

Initial and follow-up sends verify owner identity/policy and exact selected targets before
clearing drafts. Failed checks retain input. Sentinel executors and immediate steering expand
links into provider-only structured context behind the owner flag; sent rendering uses inert
badges. References grant no permission to send, navigate, launch, reassign, delegate or implement.

### Follow-up suggestions

`FollowUpInputArea` reuses `SuggestionChips`: one non-wrapping, horizontally scrolling
row of compact outline pills (long text truncated, full text in the tooltip) with the
dismiss button inline at the row end. Ordinary clicks fill the composer and
Ctrl/Meta clicks send. Sentinel clicks send the named action through the same `onSend` / `useSendMessage` owner-qualified
flow, including draft, attachment and pending-context guards. A synchronous guard
prevents duplicate activation while submitting. Native buttons share mouse and keyboard
activation; rendering suggestions sends nothing and grants no execution authority.
`ChatDetail` resolves the flag from the owning server; unresolved or unavailable remote
owners stay off. Server guidance and schemas live in [llm-tools.md](../llm-tools.md).

### Follow-up toolbar

`FollowUpInputArea` lays out provider chip → `ModePillSelector` → model picker →
`EffortPillSelector` (only when the parent supplies `onEffortChange`) → flexible middle
hosting a right-aligned `ComposerMetaStrip` → tool buttons → `QueueFollowUpButton`.

The flexible middle is `flex-basis: 0` + `min-w-0` + `container-type: inline-size`, so the
meta strip can never push the toolbar onto a second row: it grows into free space, shrinks
by truncating the cwd path, and — because basis-0 makes its width equal the toolbar's free
space — container queries hide unshrinkable pieces rather than letting them overlap.

The toolbar measures itself with `useContainerWidth` (`wideThreshold` 820px,
`mediumThreshold` 640px) and sheds progressively: below 820px an icon-only model chip and
cwd basename while context usage collapses to its existing percentage; below 640px mobile
controls (mode pills become tap-to-cycle, slash/attach fold into a "⋯" menu) driven by the
container signal, not the `lg:` viewport gate; below 380px provider chip and Send go
`iconOnly` with accessible names preserved. The toolbar is
`flex-nowrap` at every viewport and never wraps to a second row. With `features.chatProviderSwitching` enabled, idle Ask and Autopilot conversations
list concrete providers from the owning server. Workflow-owned, active, queued, cancelling,
compacting, rewinding, and interactive-waiting conversations expose an accessible disabled
reason. `Auto` and the new-chat provider keyboard shortcut remain unavailable in follow-ups.

A cross-provider choice opens `ProviderSwitchConfirmDialog` before changing composer state.
The dialog identifies the active and target providers, explains that the bounded transfer is
not lossless, and confirms that visible history and workspace state stay unchanged. Confirm
sets only a pending provider; Send adds that provider to `ProcessMessageRequest`. Cancel,
Escape, close, and backdrop dismissal preserve the draft and active selection. Target model,
reasoning, and effort-tier catalogs use the conversation owner's server; returning to the
active provider clears the pending switch without another warning.

`providerSwitchTelemetry.ts` emits typed browser events for selection attempts, confirmations,
and cancellations. The payload is limited to source provider, target provider, workspace ID,
and process ID; dialog telemetry does not call the server or mutate conversation state.

### Focused-composer shortcuts

Model and slash menus keep first priority. With the input focused and no menu open,
`Shift+Up/Down` cycles the visible effort control in both composers (`EffortTierSelector`
skips unconfigured tiers; `EffortPillSelector` cycles Auto plus selectable efforts). In
`NewChatArea` only, `Ctrl+Up/Down` (`Cmd` on macOS) cycles provider, skipping
disabled/unavailable ones and persisting through the repo-scoped `lastChatProvider`
preference. These are absent from labels, tooltips, and ARIA copy.

### Steer and queue while a turn runs

`Enter` queues: the server buffers the message and `pending-message-added` shows it in the
queued section until the turn ends. `Ctrl/Cmd+Enter` steers (Copilot and Claude; other providers fall back to queue): `useSendMessage` adds an
optimistic user turn tagged with an `optimisticId` sent in the request. The response
`delivery` decides its fate — `steered` labels it `⚡ steered` (also set by the
`message-steering` SSE event), `queued` removes it and toasts "Couldn't steer — queued for
after this turn." so the queued entry is the only copy. A failed send also removes it.
While a turn runs, Stop replaces the Send button, so a `follow-up-delivery-mode-hint` pill
next to Stop shows the Enter action: `↵ Queue` by default, orange `⚡ Steer` while Ctrl/Cmd
is held in the composer.

Compaction (the tab's own `/compact` or Compact now, or persisted `metadata.compaction`
`queued`/`running` passed as `compactionPending`) takes the same server-decides path: sends
never steer or add optimistic turns, the server queues them behind the compaction boundary
in send order, and a refresh loads the queued entry when the chat had no live stream. Only a
second `/compact` is dropped while one is in flight.

### Slash commands

`slash-command-parser.ts` owns built-in recognition, while `useSlashCommands`
turns skill-backed built-ins into selected skills and removes their command token
from the submitted prompt. `SlashCommandFeatureState` carries the `cronEnabled`,
`canvasEnabled` and `browserEnabled` gates through parsing and menu construction. Initial and
follow-up chat filter both the built-in item and a server-returned skill with the
same gated name; queue and shared-dialog skill selection keep their ordinary
skill behavior.

Slash-command autocomplete matches the typed text anywhere in a command or skill
name, case-insensitively. Exact matches rank first, then prefix matches, then
substring matches. Within a match tier, built-in commands rank before skills and
the source order remains stable. The hook and menu renderer share the same matcher
so keyboard selection and visible row order stay aligned.

`/canvas <request>` selects the bundled `canvas` skill and leaves `<request>` as
the prompt. Its inline hint is shown only while the request is empty. With
`canvas.enabled` off, the command is absent and manually typed `/canvas` remains
ordinary prompt text.

`/browser` activates sticky `metadata.browserMode` on the conversation. The menu
and removable Browser pill require the desktop bridge and the owning workspace's
enabled browser tool. `useBrowserToolEnabled` resolves clone-routed tool settings,
invalidates on config changes, and rejects stale owner responses. The pill clears
the flag through the existing owner-scoped `processes.patchMetadata` API. Activation
adds short guidance to each user turn; it does not authorize or block tool execution.
With `browserControl.enabled` off, typed `/browser` remains ordinary text.

Callers that build a menu (initial and follow-up chat) pass the feature state in.
Everyone else mounts `useSlashCommands` bare, and the hook reads the flags from
`utils/config` inside `parseAndExtract` — never during render. Keep it that way:
the hook is mounted by surfaces with no slash-command UI (Resolve Context, the
markdown editors, PR panels), and a render-time flag read makes every one of
those suites depend on the config module.

### Repo mentions (`#`)

In a repo-group chat, `#` opens `RepoMentionMenu` (`useRepoMentions`, trigger
`getRepoMentionContext`). `useRepoMentionEntries` lists the group's members, then
the repos of every online remote CoC server from `ReposContext`, one "Remote ·
<server>" section per server. Remote rows are offered only when the group is
local, because a remote group's turn resolves handles on that remote. Outside a
group chat, `#` is ordinary text.

Picking a row inserts plain text only: `#<name>` for a member, `#<name>@<server-slug>`
for a remote repo (`remoteServerSlug`: lower-case, runs outside `[a-z0-9_.-]` become
`-`). The model knows members from `repo_group_context`. For remote handles,
`decorateChatTurnPrompt` calls `workspaces/remote-repo-refs.ts`, which scans the
user's prompt and, only when a handle is present, resolves it through the route-layer
`WorkspaceDirectory`. Matches are appended as a `<remote_repo_refs>` block with the
repo, server and `remote:<serverId>:<workspaceId>` id, and point the model at
`send_to_conversation`, `list_workspaces` and `get_conversation`. Remote repos grant
no directories, and the block is not persisted on the turn. The server and dashboard
slug rules must stay identical.

### ComposerMetaStrip and the warm dot

`ComposerMetaStrip` carries the cwd chip, the context-window fuel gauge, and a provider
badge for non-Copilot sessions. The gauge renders a segmented system/tool/conversation
breakdown when `useChatSSE` receives all three persisted snapshot values
(`sessionSystemTokens`, `sessionToolTokens`, `sessionConversationTokens`) or the same fields
from live `token-usage`; otherwise it falls back to a single-colour bar.

The gauge and `ContextWindowIndicator` share `ui/ContextUsagePopover.tsx`: the
breakdown table + model footer, and `useContextUsagePopover` (hover previews; trigger
click/tap/Enter or any click inside pins, a second trigger click closes; focus inside keeps
it open; Escape closes, refocusing the trigger when focus was inside; outside press unpins).
`CONTEXT_POPOVER_CLASS` draws a transparent `after:` bridge over the `mb-2` gap so pointer
travel from the gauge into a hover preview never leaves the container.

### Auto-compact control

Every `ChatDetail` chat (all modes and embedded chat panels) passes `autoCompact` from
`useChatAutoCompact` (`features/chat/AutoCompactPanel.tsx`, owned by `ChatDetail` so drafts
survive closing the popover). Refrain job chats (`isJobManagedChat`) show the job's setting
read-only; `readOnly` and owner-unresolved views block writes, resume and cancel; OpenCode
blocks turning on but allows turning off. Native Copilot CLI sessions have no control.

The single row contains a switch and numeric k-token input; the switch saves immediately and the input commits on Enter/blur. One status line includes queued
Cancel or paused Resume. The per-chat default is OFF, with 700k matching the mock design.
The absolute `thresholdTokens` survives model changes; unknown limits and thresholds
at/above the context limit show warnings without capping or disabling the setting.

Saves serialize through clone-routed `processes.updateAutoCompact`; drafts, in-flight
results and actions belong to the exact client/workspace/process owner. Enter plus
blur deduplicates, newer drafts survive earlier saves, and failed saves retain edits.
Live state arrives through `useBotControlUpdates`. Both popovers preserve the usage
breakdown and model footer and expose auto-compact settings when the context limit is
unknown; gauge ticks derive from absolute tokens only when below a known limit.

`WarmIndicatorDot` reflects this conversation process's backend warm-client state, with
display and side effect split (`features/chat/hooks/`):

- **Display is stream-only.** `useWarmClientStatus({ workspaceId, processId, provider })` opens the
  provider-scoped warm-only SSE stream (`/processes/:id/stream?warm=1&provider=...` via `cloneApiBase`), maps
  `warm_status` frames to `cold | warming | warm | active`, and resets to `cold` on
  process/workspace change, error, or unmount. The initial snapshot makes an already-warm
  conversation show the dot immediately. The dot is **never** set from a POST response —
  the stream is the single source of truth, with no client-side TTL or decay.
- **Side effect** is `useTypingPrewarmClient({ input, workspaceId, processId, provider,
  enabled, debounceMs })`: the first non-empty input schedules one debounced
  `client.processes.prewarm(processId, { workspace, provider })` through
  `getCocClientForWorkspace`, fires at most once per typing window, re-arms on empty input
  or a `(workspace, process, provider)` change, and swallows errors. The confirmed pending
  provider drives both the POST and stream; otherwise they use the active provider. The
  server prewarms under the process id warm key, so other conversations in the same cwd
  stay cold. `FollowUpInputArea` gates it with
  `enabled: !inputDisabled && !sending && !isActiveGeneration`.

Claude and other non-warming providers only emit `cold`, so their dot is an invisible
spacer.

### Attachments

File and image attachments flow through the shared `useFileAttachments` hook before the
new-chat, follow-up, note-chat, queue, task-generation, review-chat, For Each, and Map
Reduce send paths serialize them. Browser-supported raster images at or above 64 KiB (`png`,
`jpg`/`jpeg`, `webp`) are canvas-downscaled to at most 1600px on the long edge and
re-encoded as JPEG **only when that reduces the payload**, before the wire
`AttachmentPayload` / `images` data URLs reach the server. Smaller, unsupported, and failed
conversions keep their original bytes.

`InitialChatComposer` persists pending attachments to a per-tab `sessionStorage` sidecar
(`attachmentDraftStore`, key `coc.attachmentDraft.<draftKey>`) keyed by the same `draftKey`
as the `useDraftStore` text draft, so pasted images survive in-SPA navigation. Only the wire
`AttachmentPayload` subset is stored — client id and category are regenerated by
`useFileAttachments.restoreAttachments` — and saves over ~2 MB serialized are skipped to
avoid quota errors. The sidecar clears on successful send and Ralph direct-goal launch, and
resets when switching to a draft key with no saved attachments. Follow-up composers and
`EnqueueDialog` do not use this path.

### Browser annotation drafts

`browser-annotation-chips.ts` keeps comments and native PNGs in memory under the
exact workspace, concrete server route and chat. With no chat, browser tabs target
`newChatBrowserAnnotationOwner`; Activity's `NewChatArea` supplies that same owner
to `InitialChatComposer`. Other initial-composer adapters opt in explicitly.
Chips count as sendable content. First messages append serialized page context and
validated screenshot attachments after parsing user commands, enforce combined
attachment limits, and consume only unchanged accepted snapshots even on navigation.
Failed admission retains comments and PNGs; concurrent edits remain queued.
`InitialChatComposer` publishes an exact-owner modifier sender that launches only
that comment and PNG with the current AI/chat settings. It leaves navigation,
draft text, attachments, context and other chips intact. Workflow launch modes and
pending submissions refuse immediate sends; uncertain failures never replay.

Linked-chat modifier sends prefer the uniquely mounted exact-owner sender. With
no mounted composer, `browser-annotation-standalone-send.ts` verifies the process
and workspace on the exact local/clone route, rejects route/composer changes during
preflight, and posts one text/PNG snapshot. The server resolves the destination
mode, provider and session. Per-owner admission excludes overlapping modifier sends;
accepted snapshots consume only unchanged chips, including after navigation.

### Sentinel drafts and to-do context

Refrain grips use the versioned `sentinelRefrainDrop.ts` MIME carrying only the
refrain ID and exact workspace, parent Sentinel and concrete server route.
`FollowUpInputArea` reads `sentinelTodos.jobs.list` on that owner and appends the
current saved instructions as editable draft text. Pending reads block sends and
duplicate drops; owner changes, unmount and changed endpoints discard late results.
Failed reads retain the draft, including typing during loading. Copy feedback uses
the composer's existing drop overlay, independently of context-attachment flags.
Dropping grants no authority to run, edit or schedule the refrain.

Sentinel To-do rows share the pointer drag MIME, `useAttachedContext` and
`AttachedContextPreviews`; their Attach action uses `activeChatAttach` without
new-chat seed fallback. Row context gestures and the overflow trigger share
`ChatHeaderOverflowMenu` actions, preserving native selected-text, editor and link
menus and restoring the originating focus on keyboard dismissal.
`sentinelTodoContext.ts` binds each pointer to the parent workspace, Sentinel
process and concrete server route. Both the ledger and context
attachment flags gate the surface. Remote reads require concrete clone identity;
unresolved owners never fall through locally.

`FollowUpInputArea` reads the owning ledger before adding a chip, blocks sends while
reads are pending, and discards obsolete owner responses. `useSendMessage` re-reads
on explicit send and serializes escaped, whitelisted item details in the existing
pointer block: ID, title, type, status, archive state, completion condition, notes
and target repo. Draft changes invalidate pending reads; failed sends retain chips
and text. Context grants no execution/delegation authority, especially for manual
tracking. Missing items and unavailable owners surface inline errors.

`SentinelTodoMessageDialog` is a controlled, in-memory composer surface for one
fixed To-do and ledger owner. Its caller owns the draft, destination labels,
context readiness and admission. The shared modal traps/restores focus; loading
blocks submission and pending admission blocks editing and dismissal. Inline
errors retain text. The surface performs no routing, context reads or message I/O.
`sentinelTodoMessageContext.ts` captures durable server identity and the concrete
ledger owner from dashboard topology. Its read-only preparation requires both
existing gates and verifies health around exact Sentinel process/item reads,
rejecting replaced, offline or stale destinations. Reads accept cancellation and
have a ten-second deadline; callers abort on draft changes. It returns current
escaped context through the shared serializer and never writes ledger or chat state.
`sentinelTodoMessageAdmission.ts` serializes one dialog's preflight and normal
queue admission with an in-memory single-flight guard. It preserves recorded
chat style and leaves model/effort/provider/mode to destination follow-up policy.
Only a matching process ID and valid turn index confirm admission. Post-dispatch
transport errors, invalid responses and a thirty-second deadline require explicit
duplicate-risk confirmation before retry; late responses never revise outcomes.
`SentinelTodoMessageComposer` binds the surface and helpers to one immutable
captured target. It retains drafts on failure, cancels stale opening reads on
text/route/topology changes and revalidates on explicit send. Failed initial
reads remain retryable. Live gates block admission; synchronous UI locking spans
preflight through admission. A focused separate confirmation authorizes uncertain
retry. Only confirmed admission invokes the host success callback. The controller
is independent of mounted conversations.

`UnifiedTodoTab` hosts it above ledger
owner/transport remounts, preserving the captured destination and draft through
row refreshes. One menu action serves context gestures and overflow with origin
focus restoration. Live default-off `sentinelEnabled` and
`sessionContextAttachmentsEnabled` gate entry/admission; capture errors and
confirmed queued notices stay on the current page without changing selections.

### Session-context attachments

With `features.sessionContextAttachments` enabled, chat/process rows, Ralph
session group rows, Work Item list and hierarchy rows, Git commit rows, review-header commit switcher
rows, branch range headers, Git review changed-file rows, right-panel source-file tabs, and Pull Request rows become copy-drag context sources. `NewChatArea`,
`FollowUpInputArea`, and the desktop repo header Queue Task / Ask buttons accept them.

Drops and sends enforce a shared three-item cap, feature gating, exact-source
duplicates and session self/current-child checks. Sessions, Ralph sessions, Work
Items, ranges and PRs retain same-workspace checks; To-dos require their Sentinel
owner. File/diff snippets are self-contained. Commit and whole-file pointers permit another
workspace on the same concrete server, including a group's member repositories;
unresolved or mismatched servers fail closed. Only session/Ralph pointers require
`get_conversation`. `AttachedContextPreviews` retains removable chips and shows
commit source repository names (with workspace-ID fallback) and clone ownership.

Commit row body drags are copy-only; reorder remains on the grab handle.
`RepoGitTab.sourceSelectionId` reaches `useCommitListDragController` through the
list pane. Each commit retains its member workspace and `sourceRoutingRef`;
`WorkspaceOwnerContext` overrides global routing for colliding IDs. Initial and
follow-up composers revalidate that owner before serialization, and duplicate
keys include server, workspace and hash. The review-chat rebind target is in
[chat.md](chat.md).

Repository `PreviewPane` hosts opt into the shared Monaco editor's
`selectionContext` prop with the plain workspace id, repo-relative path and
`destinationId` taken from the pane's concrete clone route (the workspace id for
local panes). Right-panel tabs forward their persisted owner route through
`PreviewPane`. The editor passes this destination separately from the payload
to the pill; payloads retain the plain server workspace id.
`shared/monaco/MonacoSelectionAttachPill` observes cursor
selection, layout, scroll, blur and focus, reads the live model, and routes
file-selection payloads through `activeChatAttach`. Refocus restores retained
selections; attached selections stay dismissed until selection or model changes.
`selectionPillPosition` places it below the selection end. File editors pass
`keepInView`: while any selected line is on screen the pill flips above an end
line without room below and pins to the bottom edge when the end is scrolled
out (Ctrl+A, last lines of a file); diff editors hide it instead.
`MonacoFileEditor` publishes its `selectionContext` with the model mount, so
the split `UnifiedSourceMirror` attaches through the same pill and identity.

Rendered Markdown in a writable `PreviewPane` mounts
`shared/markdown-document/MarkdownSelectionAttachPill` with the same owner
identity. It shares the `SelectionActionsGroup` shell with the Monaco pill,
follows `selectionchange` inside the preview and attaches the selected rendered
text as a file-selection payload. `markdownPreviewSelectionLines` maps
`md-line[data-line]` markers (plus `strippedFrontmatterLineCount`) to raw-file
lines; code blocks and tables resolve to their own source lines. Attached
selections stay dismissed until the selection, content or owner changes.
`ChatDetail` passes its `sourceSelectionId`
as `attachmentDestinationId` to both follow-up layouts. `FollowUpInputArea`
subscribes by that owner identity, falling back to its workspace id when omitted;
validation keeps the raw workspace id. Owner changes replace the subscription.

Chat pop-out openers serialize that owner as `sourceSelectionId` alongside the
raw workspace and clone endpoint. `PopOutChatShell` registers the explicit clone
key and forwards the owner to `ChatDetail`; header and desktop Activity-row
openers resolve endpoints from that owner, preserving an explicit source endpoint
and keeping explicit local owners off the active remote clone.

The last-focused visible subscriber validates, adds the chip and focuses its input. Composers in
hidden or inert panels decline before changing attachment state or focus; routing
tries the next subscriber, then falls back to `newChatSeedContext`. The channel's
first argument is the destination identity; remote callers use a concrete clone
key while payload `sourceWorkspaceId` remains the plain server workspace id.
`pushNewChatSeedContext(payloads, destinationId?)` stores that destination with
each seed, defaulting to each payload's source workspace when omitted.
`drainNewChatSeedContext(destinationId)` preserves other owners' seeds; an
omitted destination drains all. `NewChatArea` opts the shared initial composer
into seed consumption with `newChatSeedDestinationId` set to its
`sourceSelectionId` or local workspace id. Pop-out commit/PR adapters pass their
diff panel's owner through review panels and placement frames to both the
initial seed consumer and active `ChatDetail`. Closed or hidden review composers
preserve buffered selections until opened. Inline commit hosts pass
`attachmentDestinationId` through `CommitReviewChat` as `sourceSelectionId`
for lens, pinned and classic panels. Notes and inline review adapters leave
seed consumption unset. `ChatListPane` pushes with its Activity routing target.
Visible, feature-enabled consumers retain the destination while capability
resolution is pending and discard stale-owner items. File and diff seeds focus
the input after validation, including duplicate feedback. Consumers retry on
render so owner and panel visibility changes can make them eligible. Generic
file viewers and trusted absolute paths do not opt in. File-selection payloads
cap text at the shared 4000-character limit before routing, retaining truncation
through normalization and chip creation. Their blocks
include a repo-relative path, line range and a capped fenced snippet; user-turn
parsing restores their context cards. `MonacoFileDiffViewer` mounts
`MonacoDiffSelectionAttachPill` in each side editor via the adapter's
`getSelectionEditor`; side-local portals share the same overlay lifecycle.
`monacoToSelection` and `createMonacoDiffSelectionDragPayload` supply the existing
diff-selection shape using live model text and computed line changes.
`FileDiffPanel` and `WorkingTreeFileDiff` supply workspace/path/ref metadata.

Pointer attachments emit blocks: `<attached_session_context>` for single
sessions, `<attached_ralph_session_context>` for Ralph groups, and
`<attached_pointer_context>` for Work Item, whole-file, commit, range, and PR references. Pointer blocks
store the source workspace ID and stable identifiers (work item ID/number, commit hash,
base/head refs, PR ID/number) plus safe labels, titles/statuses, and summary counts. They
never store work item bodies, diffs, PR descriptions, file contents, or latest-turn
previews. The Ralph block stores workspace ID, session ID, phase/status, title, latest
activity, process/iteration counts, and ordered child process IDs. Single-session drag
payloads title themselves from custom title/title/displayName, then prompt preview or prompt
metadata, then process ID — never `lastMessagePreview`.

Commit and whole-file blocks persist the concrete clone in `source_routing_ref`
(absent for page-origin sources). Retrieval uses the source workspace; the
`repo_group_context` member listing maps workspace IDs to roots. Persisted-card
parsing retains that owner. Drops embed references without fetching content.

`GitFileReview` uses `DiffSource.fileContextRefs` to attach `git-file` pointers
with exact path, immutable revision and side. Commit deletions use the first
parent; range deletions use the merge base. Other files use the reviewed head
and rename destination. Unknown owners and mutable refs disable dragging.
`gitFileContext` validates payloads and deduplicates by server/repository/revision/path.
Instructions require whole-file Git retrieval and prohibit working-tree or
repository substitution; Explorer `FILE_PATH` drops retain plain-text insertion.

### Working-tree file pointers

`createWorkingTreeFileContextPayload` builds `git-file` pointers with
`side: 'working-tree'`, no revision, and the concrete workspace/server owner.
Explicit `null` pins page origin despite remote workspace-ID collisions;
unknown owners and non-repo-relative paths disable dragging. Null revision
separates current-file references from reviewed snapshots. Initial and follow-up
composers share gating, limits and deduplication. Retrieval reads the current
working file in its source repository and reports unavailable files without
substituting another path, repository or snapshot.

`UnifiedPanelTabStrip.contextDragPayload` adds that pointer MIME to `file` tab
drags, including Markdown previews, while attachments are enabled. Its
`copyMove` and omitted `text/plain` preserve tab reorder and split docking.
`WorkingTree` flat/tree rows and `WorkingTreeAllFilesDiff` review rows use
copy-only drags through `workingChangeContextPayload`. Paths are relative to
the owning workspace root, including nested repositories; rename destinations
are retained. Deleted files, paths outside the owner root and removed status
entries retained for dirty editors cannot be dragged. Staged rows reference
the current disk file, not index content.

`ConversationTurnBubble` parses persisted blocks on user turns and renders collapsed cards
showing pointer metadata plus a raw-block copy affordance; raw mode exposes the exact
persisted content.

### Provider, mode, effort, and style selection

New chats pick a per-chat provider with `AgentSelectorChip`. With
`features.autoAgentProviderRouting` enabled, `Auto` joins Copilot, Codex, and Claude:
selecting it persists `lastChatProvider: "auto"` for the workspace, omits an explicit
provider override, and sends only `context.autoProviderRouting.requested` so the server
resolves a concrete provider at scheduling time. With the flag disabled, persisted `auto`
selections are ignored and the composer falls back to a concrete provider. Concrete
selections send `payload.provider`. Follow-ups show the pending concrete provider in the
composer and the active binding everywhere else. `resolveActiveChatProvider` resolves a valid
`activeProviderSession.provider` before each surface's original fallback and drives the composer,
provider badges, and metadata provider display. Model and effort catalogs follow the
composer provider on the owning server. Follow-ups never offer Auto and omit the provider
field unless the user confirms a different provider. Optimistic turns carry the requested
provider or active provider without adding an implicit request override; server streaming
attribution is covered in [chat-conversation.md](chat-conversation.md).

`repos/modeConfig.ts` owns the central `WORKFLOW_REGISTRY` — labels, icons, tooltips, pill
dots, accent colors, categories, surfaces, and feature flags for every chat and workflow
mode. `ModePillSelector` derives Ask and Autopilot from it, and both composers derive
visible options through the registry-backed visibility helper: Ralph appends where its flag
and eligibility rules allow; For Each and Map Reduce append in New Chat under their flags.
In New Chat, `ModePillSelector` renders Ask, Autopilot, and an optional Workflow dropdown as
one segmented pill, the composer card taking the selected workflow's accent. Prompt
schedules expose Ask and Autopilot only. Loaded draft/task/schedule records with
`mode='plan'` normalize to Ask, which has no pill, badge, tooltip, icon, or
custom-instruction tab. Accents: Ask yellow, Autopilot green, Ralph purple, For Each sky
blue, Map Reduce indigo.

`EffortPillSelector` drives the per-turn `reasoningEffort` override (Low/Medium/High;
`null` = no override, falling back to the persisted per-model effort then the SDK default).
It is structurally a dropdown in `AgentSelectorChip` style; the `Auto` entry clears the
override and is what re-clicking the selected level toggles to. New chats persist the choice
alongside the draft (`useDraftStore` → `Draft.effortOverride`). Follow-ups thread it through
`useSendMessage → ProcessMessageRequest.reasoningEffort → POST /api/processes/:id/message`
into `bridge.enqueue` (queued) or `bridge.executeFollowUp` (direct/buffered); the server
mirrors it into `task.config.reasoningEffort` via `queue-shared.validateAndParseTask` so
executors read one canonical location.

Effort-tier mode is enabled by default through `effortLevels.enabled` and can be turned off
live from Admin to get the separate model picker and reasoning-effort controls.
`EffortTierSelector` lists `Very Low`, `Low`, `Medium`, `High`. For concrete providers,
each row and tooltip shows the model and effort the tier maps to (empty effort shows as
`Auto`) and unconfigured options stay disabled with an Admin tooltip. Under Auto, every tier
stays selectable and tooltips explain that provider and model resolve at scheduling time.
When the owner passes `onCustomChange` (both chat composers do), a **Custom model &
effort…** row opens an in-menu panel: the model list is the selected provider's own
`useModels` catalog and the effort buttons are Auto plus that model's
`supportedReasoningEfforts`. A custom pick replaces the tier (chip `✎ <model> · <effort>`),
is sent as plain `model` + `reasoningEffort`, and is cleared by any tier pick or provider
change; it is unavailable under Auto. New chats send `config.customModelEffort: true`, and
the lifecycle runner seeds `metadata.afterCustomModelEffort` (`{ model, reasoningEffort }`) so
`ChatDetail` restores it for follow-ups; follow-up picks PATCH that key and a tier pick
unsets it.
The shared selector opens the existing server-wide tier editor through
`admin/openConfiguration.ts`, carrying its exact workspace owner and concrete provider
(Auto leaves provider selection to Admin). Composers, compact settings, review and modal
controls retain their drafts and selected tier. Unresolved owners and external catalogs
without an explicit configuration owner cannot fall back to local settings.

`ChatStyleSelector` renders a `Style: <label>` chip after Effort in both composers when
`features.chatStyleSelector` is on. Options come from `CHAT_STYLES` / `CHAT_STYLE_LABELS` in
`@plusplusoneplusplus/coc-client` (`Default` first, then Human, Direct, Terse,
Structured) — only the one-line descriptions live in the component; do not re-list the wire
values. Every style is always selectable, with no per-provider configuration.

`useChatStyleSelectorEnabled(baseUrl)` resolves the flag against the server owning the
target: with no `baseUrl` it reads live dashboard config and subscribes to
`DASHBOARD_CONFIG_UPDATED_EVENT`; with one — the clone's raw server root from
`useResolveCloneBaseUrl` / `sourceRemoteInfo`, the shape sibling hooks like
`useAgentProviders` take — it appends the configured api base path itself (mirroring
`cloneApiBase`; remote servers are never container-mode) and fetches
`${root}${apiBasePath}/config/runtime`, cached per root, treating unreachable or older
servers as unsupported.

`NewChatArea` shows the chip for Ask/Autopilot only and always starts on
`DEFAULT_CHAT_STYLE` — no preference seed and no `preferences.patchRepo` write, so a
workspace never carries a style into a new chat. `ChatDetail` *derives* the follow-up style
rather than syncing it into state: a `chatStyleOverride` (null until the user picks, reset
on task change) takes precedence over `processDetails.metadata.chatStyle` (missing or
invalid reads as `'default'`), so a late or partial process record still lands the right
style while a user pick is never clobbered. `useSendMessage.buildMessageRequest()` includes
`chatStyle` only when the flag is on. `ConversationMetadataPopover` shows the `Style` row
unconditionally, `Default` included, because Default is a real state. The style is prepended
to the user message server-side and appears verbatim in the user bubble — the SPA does no
stripping, and Style has no keyboard shortcut.

The model-picker chip in both composers mirrors `AgentSelectorChip` and has no inline clear.
When a `modelOverride` is set, `ModelCommandMenu` renders a `Use default` entry calling
`setModelOverride(null)`. `NoteChatPanel` reuses the menu without `onClearOverride`, so the
clear row appears only in the chat composers.

### Shared modal AI controls

Modal job-submission dialogs use `shared/ModalJobAiControls.tsx` for New Chat-compatible
provider/model/reasoning controls. Its `useModalJobAiSelection()` hook centralizes
workspace-scoped `lastChatProvider` restore/persist, provider-scoped model catalogs,
effort-tier mode, the plain picker + `EffortPillSelector` fallback, optional initial
selections for Resume-style flows, a dirty bit, and resolved payload values. The provider
list subscribes to `DASHBOARD_CONFIG_UPDATED_EVENT` so Auto availability follows live
routing-config changes; caller-supplied provider lists stay authoritative. Concrete
selections resolve to `{ provider, model?, reasoningEffort? }`; Auto resolves to
`{ effortTier, autoProviderRouting: true }` with no provider/model override, and submitters
translate that flag to `context.autoProviderRouting.requested` or route-level
`autoProviderRouting: true`, so scheduling picks a concrete provider first and then expands
the tier through that provider's configuration.

Consumers: `queue/EnqueueDialog.tsx` (Advanced area — Ask AI, ad hoc autopilot tasks,
skill/context-file runs, bulk submissions, floating-chat launches),
`tasks/GenerateTaskDialog.tsx` (→ `/api/workspaces/:id/queue/generate`),
`shared/UpdateDocumentDialog.tsx`, `features/work-items/WorkItemExecuteDialog.tsx` (through
`RunSkillPanel` → `/api/workspaces/:id/work-items/:wid/execute`), and
`features/chat/SkillContextDialog.tsx` (git commit, multi-commit, branch-range skill runs).

`queue/SkillPicker.tsx` splits its search box and repo/global grouped keyboard-navigable
list into an exported `SkillPickerPanel`; `SkillPicker` wraps it in the multi-select
trigger/chips popover and `queue/SkillBrowserDialog.tsx` wraps it in a centered
single-select modal. The Git tab's commit context menu lists the top `MRU_SKILL_LIMIT`
skills (ranked by `rankSkillsByRecency` over the `commitSkillUsageMap` preference) inline
under **Use Skill**, with a browse-all entry opening `SkillBrowserDialog` rather than a
third-tier hover submenu. `useGitSkillActions` snapshots the context-menu target into
`skillBrowserContext` when the modal opens and replays it through
`startSkillRun(name, target)` on pick, so the confirm dialog and MRU recording behave the
same as the inline entries.

## Ralph launch surfaces

`features/chat/RalphGrillSetupPanel.tsx` renders the multi-agent grilling setup card when
`features.ralphMultiAgentGrill` is enabled (disabled by default). New Chat Ralph grilling
(`NewChatArea`) and promoted ask-mode chats (`FollowUpInputArea` via `ChatDetail`) share the
card: choose Light/Standard/Deep depth, see inherited provider/effort defaults once, and
expand individual role rows only for per-role overrides before the consolidated
question-planning turn is submitted. While the server runs the grill-agent preflight,
`ConversationArea` renders the transient `ralph-grill-planning` SSE state as a status card.
The live `ask_user` form then renders grill planning metadata from `pendingAskUser` as one
card with grouped role sections — it does not create separate agent threads or separate
answer submissions ([chat-conversation.md](chat-conversation.md)).

`shared/RalphExecutionRepoSelector.tsx` backs every Ralph start surface. Launch callers pass
a transient source reference with the physical `workspaceId`, the clone-qualified
`selectionId` from `getRepoSelectionId(repo)` when available, and a `baseUrl` fallback for
clone-routed pop-out windows. The selector builds targets keyed by `(serverId, workspaceId)`
(`local` is the dashboard server), resolves remote selection IDs by exact server and
workspace, and uses a unique normalized base URL only as a compatibility fallback. It never
treats a missing clone-registry entry as evidence that the source is local. An unresolved,
ambiguous, connecting, or cached-offline source stays unselected behind a focused
availability warning, while unrelated remote aggregation warnings do not disable healthy
targets. A repo-group source (`group-*`, local or clone-qualified) resolves to status `group`:
no warning and no automatic pick, so the user chooses the member repo. Its goal file is read
from the page origin for a local group and only from the group's own `baseUrl` for a remote
one; a local group chat also receives the launched-session pointer. Repo refreshes and reconnects restore the source target until the user explicitly
picks another, after which the open dialog owns that choice. Source-less callers keep the
first-available default.

`features/chat/RalphStartPanel.tsx` drives `ModalJobAiControls` from the selected execution
workspace and reuses `/api/processes/:id/ralph-start` only when the resolved source and
selection share an exact target key. `shared/RalphLaunchDialog.tsx` uses the same target
identity for direct goal-file launches from Notes and New Chat and can accept a caller-owned
resolved AI selection. Every cross-workspace or cross-server launch posts to the target
server's `/api/ralph-launch`, and source paths are forwarded only on an exact source-target
match. `features/chat/RalphWorkflowPane.tsx` uses `ModalJobAiControls` in both the
stuck-session Resume and completed-session Continue-loop confirmations, each initialized
from transient session `resumeDefaults` when recoverable and disabled while submitting.
