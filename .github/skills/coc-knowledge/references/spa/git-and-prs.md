# Dashboard SPA — Git & Pull Requests

Git tab controllers, branch range, cherry-pick, worktree execution controls, diff
classification, composer PR chips, and the Pull Requests tab.

## Git tab

### Branch switching

`BranchPickerModal` shares local-branch search and paging across the Git header
and the collapsed-rail repository preview. The preview embeds it and supplies
its owner client explicitly. The switch endpoint rejects force requests,
queued/running/cancelling workspace processes, running Git jobs, dirty trees,
conflicts, active Git operations and unreadable repository status. It calls the
existing branch service with `force: false`, then invalidates mutable caches and
broadcasts only on success. It never stashes, discards edits or cancels jobs.

The collapsed rail's Sync preview lazily
pages `git.listCommits` on its supplied owner client. Shared `outgoingCommits`
selects the server's unpushed prefix in history order; `CommitIdentity` shares
SHA/subject formatting with expanded Git. Status changes revoke prior reads,
and missing comparisons or inconsistent history remain explicit. Outgoing row
activation uses `RailControls.onOpenGit`'s detail intent: it cancels sidebar peek
timers and preserves both collapse flags. It opens the owner-qualified commit on
the panel's `coc://git` page (`openPanelGitCommit`, `unified-right-panel/panelGitCommit.ts`)
without generic tab navigation or a URL hash write. The already-read commit
rides along through a one-slot hand-off (`repoGitTab/knownCommit.ts`, matched
by data workspace and exact hash), so a commit outside the loaded history page
shows at once with no `getCommit` and without enabling SHA lookup.
The repository Changes preview's "Open working tree" works the same way when
its host supplies `onRevealGitView` (`RepoDetail` passes
`useSplitGitPanel.revealView`, which counts as an external open): it opens the
panel's `coc://git` page on `working-tree-all` (`openPanelGitWorkingChanges`),
so the staged, unstaged and untracked diff opens beside the chat and reopens
after its tab was closed; reopening the same page refocuses it. "Open
conflicts", the tile click and hosts without a panel keep the expanded sidebar
working tree.

### Git tab Open submenu

Right-clicking the panel's `coc://git` page tab offers Open → Workspace or one
of five recent commits through the same `openPanelGitWorkingChanges` /
`openPanelGitCommit` openers, so the chat stays visible. Reads and opens use
the tab's own owner and the member its own `browserUrl` address names
(`gitTabOpenOwners`, `gitTabOwnerClient` in `panelGitCommit.ts`); a group tab
without a member asks for one, and an unconnected remote owner is never read
from the page origin. A remote group's `routeWorkspaceId` is its clone key, so
the openers file the page under the raw group id with that key as its routing
ref. The "+" menu's Git entry opens a concrete repo's branch range, or a group
root's page (focusing it when already open), which then shows the group's
remembered member.

A repo group's Git page tab (members loaded) also offers Switch repository ›:
every member in group order with the toolbar picker's branch/dirty/ahead-behind
badges (one `useRepoGroupMemberGitInfo` batch, read when the flyout opens), the
shown member as a checked `menuitemradio`, and stale members disabled with
their reason. `gitTabSwitchSource` (`UnifiedPanelGitSwitchSubmenu.tsx`) applies
the same `repos/repoGroupGitMemberSelection.ts` rules as the toolbar picker: a
pick of another healthy member updates `repoGroupGitMemberState` and rewrites
the page's address to `coc://git/member/<id>/branch-range` in place
(`setGitPageMember` with a view), so the page lands on Branch changes and its
commit switcher rather than an empty "select a commit" detail. The toolbar
picker and member canonicalization pass no view (plain history).

The Git page's address box shows a group member by its name when that name
resolves back to it alone, and resolves a typed name to the id before opening
(`gitAddressSuggestions.ts`). Focusing the box lists the group's other healthy
repos (landing on their Branch changes), the shown repo's Branch changes and
Uncommitted changes, and its loaded commits, at most 8 rows, filtered by every
typed word (names, subjects, hash prefixes) or by a typed `coc://` prefix. The
panel passes the members; the `RepoGitTab` hosting the detail publishes its
commits and branch range through a small cross-tree store keyed by its git
workspace id.

Group previews read member repositories, never a group range; their
compact cards skip history reads and empty subsections only when a successful,
resolved upstream comparison explicitly reports zero ahead. Pending, failed and
unavailable comparisons remain visible. Single-repository previews retain the
explicit empty-history state.


`features/git/RepoGitTab.tsx` is a composition shell over `features/git/repoGitTab/`:

| Controller | Owns |
|---|---|
| `useRepoGitData` | Commits, branch range, repo state, caches, `refreshAll` |
| `useRepoGitSelection` | Right-panel selection state only (no routing of its own) — `RepoGitTab` reports every resulting view upward through `onViewChange` for the host to address; `hydrateFromInitialLoad`/`switchViewScope` apply a host-persisted view back in; direct SHA lookup into the detail view; sidebar history stays paginated |
| `useGitOperationActions` | Every mutation plus all four job pollers |
| `useGitAutoPullController` | Automatic pull scheduling |
| `useGitAutoRefresh` | Timed `refreshAll` every 5 min while the tab is `active` and the page visible |
| `useGitSkillActions` | Commit-context skill runs |

Pure helpers `selectionModel`, `gitPrompts`, `gitContextMenuModel` sit alongside the
`RepoGitListPane` / `RepoGitDetailPane` / `RepoGitOverlays` presentation components.
**Every hook takes `workspaceId` explicitly and reads its client through
`useCocClient(workspaceId)`**, so git, queue, and preferences traffic targets the
selected clone's server. `useGitOperationActions` owns the pull poller and hands it to
`useGitAutoPullController`, so manual and automatic pulls can never poll concurrently;
auto-pull skips and failures report through `useTransientToast`, not the `actionError`
banner. `useGitAutoRefresh` only calls the existing `refreshAll` (local reads, no
fetch/pull) and relies on its in-progress guard; hosts that keep the tab mounted behind
`display: none` (`RepoDetail`, `RepoGroupView` → `RepoGroupGitTab`) pass `active` so the
timer pauses while hidden and restarts when shown. `RepoGroupGitTab` gives
`RepoGitTab` the raw member id as its data `workspaceId` and its concrete clone
route as `sourceSelectionId`; the page-owner/member split that keeps commit and
file navigation on the owning group (even when another server has the same
group id) lives in the host — `useSplitGitPanel`'s `memberId` and
`panelGitCommit.ts`'s `PanelGitCommitTarget.routeWorkspaceId` — so `RepoGitTab`
takes no page-owner prop. The member comes from the page's `member/<id>`
address, else the remembered per-group pick; `RepoGroupGitTab` writes that pick
into an already open page in place (`setGitPageMember`) and never opens,
focuses or reveals the page just because the group is shown.

### Review zoom geometry

The panel's Git page uses tab-local CSS zoom (see [shared zoom](shell.md#shared-web-page-zoom)).
HTML diff viewers and minimap measurements use `diffLayoutRect` to remove
`currentCSSZoom` from client geometry before combining it with scroll offsets.
Pointer and overlay positioning retain screen coordinates.

### Refresh and panel Reload

`refreshAll`'s in-progress guard covers history and branch range only; every call
still re-reads working changes and repo state, whose readers drop superseded
replies. The panel's `coc://git` Reload bumps a per-scope request in
`unifiedGitTabHost`; `useSplitGitPanel.reloadRequest` makes the `RepoGitTab` whose
detail the page shows (`detailOpen`) run `refreshAll`. A refreshed or retried
working-changes review reads with `refresh: true`, so a failed status shows an
error beside the last list instead of an empty review.

### Commit review lifetime

`RepoGitDetailPane` keys its review host by concrete clone owner and commit, owns shared
`useCommitChatPresentation` state, and renders `CommitReviewChat` independently
of overview/file content. `CommitDetail` and `FileDiffPanel` accept those controls
through `reviewChat`; standalone callers own their presentation locally. File
navigation keeps the conversation mounted and reuses `FileDiffPanel`. During
content loading, Monaco retains hidden prior models, then replaces models in the
same editor. File popovers reset; stale responses are cancelled. Clone-owner/commit
changes replace the host; Classic fallback and explicit retries dispose editors.

### Git panel header

`GitPanelHeader` is one compact row: a `repo ▾ / branch ▾` breadcrumb (the
borderless `RepoGroupGitMemberPicker` trigger, a `/` separator, then the branch
button), the ahead/behind badge, one bordered **sync group** holding the Pull
split button (chevron menu: Fetch / Pull / Push / Rebase autosquash, plus
"Pull all N repos" when a repo group passes `pullAll`) and the
`GitAutoPullControl` interval rendered `embedded` (left divider, no chevron),
and a refresh button that carries the last-refreshed time. The branch button
passes its rect to `onBranchClick`; `RepoGitTab` keeps that rect as
`branchPickerAnchor` and `BranchPickerModal` opens as a dropdown under it
(`anchorRect`: no backdrop, viewport-clamped, last-commit subject per row). The
cherry-pick target picker passes no anchor and stays a centered modal. In
compact mode the working-tree header shows `+staged ~modified ?untracked` (or
`✓ clean`) via `CompactWorkingTreeSummary` with no total file badge, and each
commit row leads with its short hash before the subject. The working-tree
header's all-diffs button opens the `working-tree-all` view
(`WorkingTreeAllFilesDiff`, deep link `working-changes`): the shared `ReviewFiles`
navigator with one full `WorkingTreeFileDiff`. There is no single-file working-tree
view: clicking a working-tree row opens `working-tree-all` with that row's `filePath`
and `stage`, and the review selects it (`ReviewFiles` remounts once the change list
loads so the requested file wins over the default first file). Every file the review
moves to is reported back through `onNavigateToFile`, so the list highlight follows
and re-clicking a row re-selects it; the deep link and view identity omit the file.
Stage labels and repository/stage/path
selection IDs separate partially staged paths in every layout. Untracked text renders
against an empty base; binary/oversized files fall back to `PreviewPane`. Paired content
and Classic patches compare HEAD/index for staged files and index/disk for unstaged
files. Rename base paths follow the requested stage, so staged rename metadata
cannot redirect an unstaged index read to the old HEAD path. Owner/endpoint changes replace the host; refresh
retains dirty buffers, including files removed from the latest change list. Internal
navigation uses `useDirtyDetailGuard`; mutable changes omit viewed-state controls.

### Commit tooltips

`CommitTooltip` and `useCommitListGestures` serve expanded Git rows and
collapsed-rail outgoing rows from their existing history metadata, without extra
detail reads. The tooltip portals to `document.body` with viewport-clamped fixed
positioning outside clipping containers. Outgoing rows share fixup metadata and
hover timing, expose the panel on focus, and retain React pointer/focus ownership
across the portal. Pointer and mouse presses inside the tooltip preserve its host;
Copy never activates a row. Outside presses, Escape, touch-start, row activation
and owner/comparison disposal cancel pending tooltip work.

### Stale working-tree recovery

`git-changed` broadcasts come only from server-initiated git operations, so a file
deleted by an external process (an agent task, an editor) can linger in the
working-tree list until the next refresh. When an untracked file's content read
(or its fallback preview's blob read) 404s, `WorkingTreeFileDiff` shows a
missing-file notice and calls `onFileMissing` once, which
`RepoGitTab` wires to `bumpWorkingChanges` so the refetched list drops the ghost
entry. Non-404 preview failures keep the plain error + Retry presentation.
The preview reads a workspace-relative path built from `RepoGitTab`'s `repoRoot`.
`RepoGitTab` resolves that root from the repos list by clone key
(`findRepoBySelectionId`), falling back to `state.workspaces`, which lists only
page-origin workspaces. Without a root, the absolute path 404s and a remote
file shows as missing.

### Job polling

A git operation response carrying a `jobId` is pending work: poll operation history to
terminal status before refreshing. Failed Drop Commit jobs render the tab-level
action-error banner.

Pull, rebase autosquash, drop commit, and reorder share `useGitOperationPoller`
(`features/git/hooks/`): `setInterval` in a ref cleared on unmount and repo switch;
workspace id plus a generation token captured per `start()` so stale ticks drop;
terminal jobs routed through per-operation `onSuccess` / `onFailure` / `onMissing` /
`isComplete`. Lifecycle in the hook, refresh and error semantics in the caller. Pull
also keeps its `pulling` flag and exposes the active job id to the WebSocket
`git-changed` handler.

### Branch range

`getBranchRange`, `listBranchRangeFiles`, `getBranchRangeDiff`, and
`getBranchRangeFileDiff` accept `base=default-branch` (default) or `base=upstream`.
`BranchRangeOverview` exposes a compact base selector and commit-scope selector.
The summary includes up to 500 real range commits via Forge's shared history
loader; metadata failure keeps files available and reports unavailable scope.
The commit menu never derives its membership from paginated sidebar history.

`useBranchRangeBaseMode` persists the choice per workspace. `useBranchRangeCache`
keys by workspace/base mode, and Refresh drops every mode for the workspace.
No-upstream fallback reports `baseModeFallback`; pop-out URLs serialize the mode.

Commit and branch review use `GitFileReview`; inline PR files use `PrFilesPanel`;
a chat's captured changes use `WhisperDiffPanel` (no transport; see
[chat-conversation.md](chat-conversation.md)). All adapt to `ReviewFiles`, which owns search, kind/status/viewed filters,
selection, directory/tree/flat layouts, overview, progress and the narrow drawer.
When review is enabled, the native Status select also carries hide-viewed as
`<status>:unviewed` options, so both filters combine in one control.
`reviewFileTree` supplies sorted compact directory trees. The directory layout
shows the folder prefix shared by all groups once (`commonReviewDirectory`),
labels headers relative to it, and drops the repeated folder subline from rows
(renames keep `old → new`; flat rows keep their folder). Typed render, row metadata
and drag capabilities keep Git revision attachments and PR classification/visited
markers consumer-owned. Optional file IDs separate selection from displayed paths;
mutable hosts can guard navigation and retain selection while an editor is dirty.
Every host uses one compact navigator header (title, matching-file badge and
Groups/Tree/Flat toggles in one row); the badge reflects the filtered list while
kind totals describe the full comparison.
Named sidebar queries adapt the layout selector independently of the named outer
review queries that control the drawer and toolbar.
Each host keys the shell by owner and comparison identity.
Optional `rowMenu(file, anchor)` items open from right-click, Menu key or
Shift+F10 on the clicked row without changing selection; `anchor` carries the
menu point and the row for focus return. Commit/branch (`GitFileReview`) and
working-tree hosts supply **Open file** (`changedFileSource.ts`): the row's
current working copy as a raw-source file tab for the diff's owner and clone
route, or the owner's Explorer deep link without a panel. Renames open the new
path; deletions disable the action. **Copy path** (`copyChangedFilePath.tsx`)
uses the shared clipboard helper and success/error toasts without selecting the
row. Commit/branch rows copy their current path; working-tree rows resolve it
against that change's own `repositoryRoot`, excluding group display prefixes
and stage IDs. Paths use forward slashes, including renames and deletions.
The same hook's `button(path)` puts a labeled copy icon beside the
`WorkingTreeFileDiff` header path; it copies the selected change's full
`filePath` exactly as shown untruncated (not the `…` label), with the same toasts.
Commit/branch file panes have no path header.
The hosts also supply **Comment**
(`fileCommentComposer.tsx`): the shared `InlineCommentPopup` composes a
file-level comment on that row's file — the source's `commentContext(path)`
(working tree: `workingTreeCommentContext`, none for untracked rows) posted
through the source's owner route with `scope: 'file'` and no selection.
Renames use the new path; deletions keep their path. Save failures keep the
draft and show the error; save or cancel returns focus to the row. A saved
comment posts `git-review-comments-updated` on the pop-out channel so open
`useDiffComments` / `useReviewComments` views re-read.
Working changes adds one destructive revert item after a separator
(`workingChangeRevert.tsx`). `planWorkingChangeRevert` picks it from the row's
stage and status — untracked → **Delete untracked file**; unstaged M →
**Discard unstaged changes** (to the index, staged edits kept); unstaged D or
staged D → **Restore deleted file**; staged M → **Revert to last commit**;
staged A/C or intent-to-add → **Delete new file**; staged R → **Undo rename**
(both paths) — and a confirmation dialog names what is lost, counting other rows
for the same paths (mixed staged/unstaged). Conflicts, a restore over an
untracked file at the same path, unsaved edits to that file and retained rows
no longer in status disable the item with a reason. Confirm posts the plan's
`expected` rows through the list's own owner client and workspace; refusals stay
in the dialog, success reloads strictly.
Displayed-order paths reach `FileDiffPanel` through a source copy, preserving all
patch/content loaders, comment context and transport; the supplied paths replace
the source’s fallback file-list loader. PR mobile/patch-only views retain the slim
inline renderer.

A vertical `role="separator"` between navigator and diff
resizes the navigator via `useResizablePanel` (drag, arrows ±16/Shift ±64,
Home/End, double-click reset; 180–560px, default 262, global
`git-review-nav-width`); a `ResizeObserver` caps it to leave the diff 320px
without overwriting the stored preference, and the drawer tier hides it. Its `GitReviewToolbar` is one nonwrapping 34px row: optional
context `header` slots (identity, classify, secondary `actions`, overflow-only
`menuActions`, below-row content), the Files drawer trigger, Search, and a
compact `GitReviewFileMenu` trigger (file index, plus reviewed count in medium
and wider panes) above a decorative progress line. The trigger opens a
non-modal `role="dialog"` panel with Overview/Read diff, Previous/Next file,
change stats, the reviewed count and Mark viewed; it stays open while those
controls are used and closes on Escape (focus returns to the trigger), the
trigger, or an outside click. Marking the focused file advances through the current displayed
order via existing selection handlers; unmarking and the last file stay in place. `git-file-review.css` container queries compact labels
(the Classify label shows only in wide panes) and move
secondary actions into the accessible More menu, portaled to the body outside
clipping ancestors. The file panel, overflow and classification settings overlays retain the source pane's query
width and track their triggers within viewport bounds (`useReviewToolbarPopover`
for the file panel and classification settings); nested model choices stay
inside the scrollable settings panel.
`useCommitReviewFiles` loads metadata rather than a combined
patch. Owner/workspace/comparison keys isolate transient state. Range sources
include resolved base/head SHAs in patch URLs and editor keys, preventing
mutable-range cache reuse. Commit metadata starts collapsed. Commit/file and
branch/file routes retain their review host and navigator. `useReviewFileNavigation`
shares mark-to-next behavior with inline and pop-out PR hosts, retaining owner and
comparison identity. Hosts supply their filtered/grouped or priority/tree display
order before review updates. Hide-viewed retains a marked last file without wrapping;
failed async toggles and superseded owner/selection completions cannot navigate.
PR progress keeps its existing local update and debounced persistence lifecycle.

### Review content search

`features/git/diff/reviewContentSearch.ts` compiles browser-side queries for
full old/new text independently of patch hunks. It shares Explorer's query-mode
type, uses Unicode whole-word boundaries, and evaluates regexes per source line.
Matches carry side, one-based line and UTF-16 columns, and the full line text;
matching has no size or result caps. Null denotes an absent side. Compilation
returns a query error for invalid regexes.

`reviewContentSearchGlob.ts` shares Explorer's comma-separated include parsing
and compiles browser-only path predicates before content loads. Empty includes
accept all files; patterns are ORed, case-sensitive and include dotfiles. `*`,
`?`, character classes and whole-segment `**` are supported. Bare patterns match
filenames at any depth; slash-containing or `/`/`./`-prefixed patterns are rooted
at the review. File paths normalize Windows separators. Invalid classes/escapes
return an error without a predicate.

`reviewContentSearchController.ts` owns a single review's transient content cache
and subscribable snapshots. Hosts supply owner/comparison-scoped file IDs and an
existing per-call clone-routed paired-content loader. Searches lazily run four
reads at a time, cache successful reads and skip outcomes across query changes, and
report completed attempts among included files. Stop prevents further dispatch;
in-flight reads settle into the cache. Binary/oversized responses become skips;
load failures remain errors until explicit Retry.

Queries and side/include filters apply to the latest replies. Disposal clears
state and suppresses late results; replacing the controller isolates owners,
comparisons and mutable refreshes.

`ReviewContentSearchPanel.tsx` subscribes to that controller and reuses Explorer's
`SearchBar` for query modes. It owns transient query/side/include controls,
compiles include globs before dispatch, and renders file-grouped side/line matches,
highlighted snippets, progress, Stop, skips and retryable errors. Row activation
and query Enter send the exact file ID and side-local match coordinates to the
host. `ReviewFiles` accepts an optional `contentSearch` capability with that controller
and navigation callback. The live, default-off `useDiffContentSearchEnabled` hook
gates its Files/Search switch and toolbar action. Switching modes retains panel
controls and cached reads independently of file-list filters. Result activation
uses the navigation guard, clears file-list filters, selects the exact file ID and
leaves overview before calling the host; the search query remains intact. Disabling the flag
unmounts the panel and stops new dispatch; hosts own controller disposal and must
replace it on owner, comparison or mutable refresh changes. The panel is keyed by
review identity. Hosts without the capability keep their file navigator.

`GitFileReview` supplies this capability for inline and pop-out commit and branch
reviews. Its controller uses the source's existing paired-content loader
with per-call clone routing. Concrete owner, endpoint, comparison, source key and
resolved refs scope the host; changed file IDs replace and dispose the controller
without resetting file filters. Equivalent metadata rerenders reuse the cache.
Each activation forwards a fresh file-qualified target to `FileDiffPanel`; ordinary
selection and external file routes clear it. Controlled route echoes preserve it.

`PrFilesPanel` owns the same controller and target for inline PR files. Its identity
includes owner/endpoint, source refs, head, origin-qualified progress and classification.
`useReviewContentSearchController` shares effect-owned cache/disposal lifetimes;
file inventories and refreshed combined patches replace its controller. A mobile
result temporarily uses `FileDiffPanel` for exact-side navigation and Classic's
Editor fallback; ordinary file navigation restores the slim mobile renderer.

`PrReviewContent` supplies the pop-out layout and `PopOutFilePanel` with the same
optional search capability. The rail retains its classification/priority/viewed
controls in Files mode and query/cache in Search mode. Repeated result activation
uses explicit navigation rather than the rail's toggle-selection action. Source,
detail and diff loads retain the concrete clone owner; owner, endpoint, PR, origin,
base/head and file inventory changes revoke the controller and target.

`WorkingTreeAllFilesDiff` supplies stage/repository/path IDs and readable stage
labels to the controller, loading through the owner's existing working-content
API. Refresh/retry and inventory changes revoke cached replies without replacing
dirty editors. Result navigation uses the dirty guard before forwarding targets
to `WorkingTreeFileDiff`; both engines reveal the matching side, and Classic
offers Editor for lines outside its current patch. Loaded-patch keys exclude
retained stale patches from coordinate resolution.

`useReviewContentSearchShortcut` tags enabled review roots and captures
Ctrl/Cmd+Shift+F before Monaco; the repo-wide shortcut yields only inside the
innermost enabled review. Repeating it focuses/selects the retained query. F3 and
Shift+F3 traverse file-ordered old/new matches, wrap and continue from clicked
results even in Files mode. The panel handles cancelable root-local step events;
empty/invalid searches leave F3 untouched. Owner changes and unmount remove handlers.

`FileDiffPanel.contentSearchTarget` accepts a file-qualified match object. New
objects reveal the side-local line/column after that file's models load, overriding
hunk navigation. Old-side Editor jumps select split layout so the original buffer
is visible; identical snapshots also open an editor when a target exists. Classic
maps source lines through `createDiffLineIndexResolver`, reveals virtualized rows
and highlights the match. Search targets bypass hunk classification filters;
lines outside the displayed patch offer Editor with the same target. Hosts clear
targets on ordinary navigation; later definition jumps supersede search jumps.

### Shared file diff sources

`features/git/diff/diffSource.ts` supplies commit, branch-range, and PR views with
patch URLs plus an optional paired-content loader. Each loader resolves
its owner client when called, so a remote clone route that
becomes available after source construction is honored. Branch-range loaders carry
the selected base mode. PR loaders use the origin-scoped content API with workspace
and repo clone-selection metadata, and the source cache identity includes the head SHA. Commit and branch factories
accept an optional concrete `routingTarget` separately from the raw workspace
payload; PR factories also accept it and include optional base SHA in cache/ref
identity. Explicit null selects page origin and unresolved remote owners fail.
`useFileDiff` aborts superseded reads and rejects delayed generations; patch cache
keys include owner endpoint, and abandoned requests cannot populate the cache.

`FileDiffPanel`, `WorkingTreeFileDiff` and `WhisperDiffPanel` share the global
`useDiffEngine` preference and the same Classic/Editor toggle; the preference defaults
to Monaco and updates all mounted file-diff surfaces immediately. The toggle is opt-in
(live `features.diffEngineToggle`, default off): while off, `DiffEngineToggle` renders
nothing and `useDiffEngine` reports Monaco, so a saved Classic choice cannot strand
users; the saved value is kept for when the toggle returns. `DiffEngineToggle` and
`DiffViewToggle` are single buttons that show the current choice and flip on click.
Editor toolbars share `DiffWordWrapToggle` and `useDiffWordWrap`, backed by the
global `diffWordWrap` preference (default false). `MonacoFileDiffViewer` observes
the shared state and updates `wordWrap` and `diffWordWrap` on mounted editors;
both split panes and the visible inline editor follow the choice across workspaces.
In Editor mode, `FileDiffPanel` loads the
paired content and renders `MonacoFileDiffViewer`; its synthetic model identity includes
the source cache key and the response's resolved base/head refs so the same path at different commits, ranges, or PR heads cannot
share a model. Branch-range sources opt into working-copy language support only
when the server returns `modifiedMatchesWorkingCopy`; their modified model then
uses the explorer's real document URI. Commit, PR, base, and ineligible branch
models stay synthetic. See [language-servers.md](../language-servers.md) for
document ownership.

Both surfaces use `resolveDiffEngineSelection` for binary, oversized,
content-load, and editor-start fallback; `DiffEngineFallbackBanner` exposes the reason.
Malformed content and synchronous loader exceptions count as content-load failures.
Recoverable failures retry with a fresh content request and editor mount, keyed by
workspace, source identity, file, and attempt. Classic retains the patch request and
comment context, including full-context and truncation controls during fallback.
User-selected Classic and patch-only sources render without a fallback reason.
Monaco supplies find, syntax, markers, layouts and hunk navigation; Classic owns
full-context and truncation controls. `isEditableTarget` in
`hooks/useScopedFindShortcut.ts` recognizes `.monaco-editor` descendants, including
native EditContext divs and textarea inputs on both diff sides. Explorer and Git
slash-search handlers yield to these surfaces, form fields, rich text, composition
and handled events; only unmodified `/` outside text entry activates search.

Classic Unified and Split viewers share `diff/observeOffsetUntilCleanup.ts`,
which delegates offset reads to TanStack and closes its callback gate before
native listener cleanup. Pending trailing scroll-stop timers can finish without
notifying disposed viewers; replacement observers retain independent live gates.

Selection pills receive a concrete attachment destination separately from the
raw payload workspace id. RepoDetail passes its source clone identity through
RepoGitTab and RepoGitDetailPane to FileDiffPanel and WorkingTreeFileDiff. Group
Git hosts derive the member clone key from the group server. Inline PR files
forward RepoDetail’s owner through PullRequestsTab, PullRequestDetail and
PrFilesPanel to FileDiffPanel using attachmentDestinationId. Working-tree
selection sources use the repo-relative path and reach the Monaco viewer as well
as Classic drag handlers. Untracked files pass that owner to PreviewPane for
file-selection attachments, blob I/O and language transport. A bare or omitted
local destination uses an explicit null route, keeping local previews independent
of the active remote clone registry. The preview is keyed by owner so changing
clones reloads the file and isolates edit buffers.

Editing: `MonacoFileDiffViewer`'s `editable` prop opens only the modified side, and
only when `isEditableDiff` holds (working-tree stage, modified model is the real
on-disk document); the original side, ref-backed sides, commit/PR snapshots, and
branch-range heads stay read-only. `WorkingTreeFileDiff` enables it for unstaged
diffs and untracked all-added comparisons, and for staged diffs only when the disk
file equals the index
(`stagedDiskMatchesIndex`, from an extra unstaged content load; the index side
then uses the real document URI via `modifiedMatchesWorkingCopy`). Otherwise a
staged diff stays read-only with a note. Saving never touches the index; Ctrl/Cmd+S (`addSaveCommand`) writes the edited text with
`explorerApi.writeBlob(workspaceId, repoRelativePath, text)`. Hunks recompute live:
the controller reports diffs against the editor's current modified text.
The header shows a Save button and a dirty marker while editable; the view reports
`onDirtyChange` / `onRegisterSave` (Explorer contract; a binary/oversized untracked
`PreviewPane` also forwards them). `RepoGitTab` wraps user selection changes with `useDirtyDetailGuard`,
which asks Save / Don't Save / Cancel (`ExplorerCloseTabsDialog`) while the diff is
dirty; a failed save keeps the prompt and the buffer. It also forwards the same
reports to `useSplitGitPanel`'s `onDetailDirtyChange` / `onDetailRegisterSave`, which
reach the panel's `coc://git` page through the dirty bridge in `unifiedGitTabHost`,
so the tab shows a dirty dot and closing it prompts (`needsDirtyCloseConfirm`
checks the page kind, like canvas, since Git is a `browser` tab rather than its
own kind; the prompt's label is the generic "Git", since the `working-changes`
address has no file segment).
`RepoGitDetailPane` passes `workingChangesRefreshKey` as `refreshKey`; each bump
re-reads the diff and both sides quietly. A clean view reloads; unsaved edits are
never replaced — when the disk text changed, a "File changed on disk" banner offers
Reload (drop edits) or Keep mine (dismiss; the next save overwrites). A successful
save calls `onSaved` (`onWorkingTreeFileSaved` → `data.bumpWorkingChanges`), so the
change list and the diff refresh; a saved staged edit then appears under Unstaged.
The host passes `editedText` / `savedText` to the viewer so `useDiffLanguageFeatures`
keeps the shared language document on the editor's text: edits go out as
`didChange`, the buffer is marked saved once the editor matches disk again (save or
dropped edits), and unmounting with unsaved edits puts disk text back. A buffer that
diverged elsewhere (unsaved explorer edit) is never written; features stay off.

File-level comments (`scope: 'file'`, no `selection`, empty `selectedText`)
never reach line viewers: `FileDiffPanel` and `WorkingTreeFileDiff` split them
off with `splitFileComments` and show them as `CommentCard`s in a "File
comments" region above the diff in both engines; sidebar clicks reveal that
card. Counts, the sidebar and CRUD include them; prompts and
`diffCommentLocation` call them `whole file` and sort them before line
comments. The diff-comments POST accepts `scope: 'file'` only without a
selection.

Both surfaces portal `CommentCard` through `MonacoDiffCommentLayer`, with placement
and selection conversion owned by `monacoCommentThreads` and `diffCoords`.
`MonacoDiffSelectionAttachPill` uses the shared Monaco selection action group
for comment authoring and chat attachment. Comment support follows `onAddComment`,
independently of attachment configuration or source availability; it converts the
side-local live range through `diffCoords` into the host’s existing comment editor.
The host retains the source’s concrete server route and raw member workspace.
`FileDiffPanel` uses each source's existing comment refs for CRUD, replies, and AI
actions; sidebar navigation reveals and expands the editor thread. Each inline card's Copy
resolve prompt action copies that one comment through `utils/diffCommentPrompt.ts`
(`formatDiffCommentPrompt`), the same formatter as the sidebar's copy-all, using the
comment's own file and refs; the card shows copied/failed feedback.

Each review also has an all-comments view: the commit toolbar's "All comments in this
commit" sidebar, the working-changes all-comments panel and the branch-range one. They
share `useReviewComments`, which reads every comment of the review from the exact owner
(commit `<hash>^`..`<hash>`, `branch-base`..`branch-head`, or `working-tree`), so files
that are not selected, loaded or still present stay listed. Owner/review switches drop
late reads; owner `diff-comment-updated` events (context on `comment.context`, or only
`commentId` on delete) refresh it. `CommentSidebar` `groupByFile` groups by full path
with line locations. Copy as prompt uses `formatReviewCommentsPrompt`: every unresolved
comment with review context, file, location, working-tree stage and exact text; resolved
ones are counted, not copied. Copy shows Copied only after the clipboard write succeeds.
Batch Send uses `useSendReviewComments` with the existing prompt formatters and
source workspace identity. `currentChatSend` binds the selected mounted `ChatDetail`
by panel scope, concrete server route, endpoint and conversation/provider binding.
Ask requires explicit confirmation to switch that exact chat to Autopilot through
its mode selector and supported follow-up mode override. Cancel and dismissal do
nothing; changed targets revoke confirmation. Autopilot sends directly. Mode-locked
workflows cannot elevate, and Sentinel retains its terminal mode.

Admission uses the captured client and normal enqueue follow-up flow. Unavailable
owners, read-only chats and empty unresolved sets disable sending; failures stay
visible and in-flight duplicates reject. Composer drafts, attachments, provider and
comment resolution stay untouched. Individual card Send to current chat uses
`useCurrentChatInsertDraft` to append and focus without submitting. Anchor relocation
matches source rows, excluding patch headers and no-newline annotations during engine
switches. Both engines share the persisted comment shape.

### Changed-file navigation

Live admin setting `features.diffFilePicker` (Admin -> Configure -> Appearance ->
Editors & Files -> Diff header file picker; runtime flag
`diffFilePickerEnabled`) defaults on; only an explicit false disables it.
`DiffFilePicker` reads it through `useDiffFilePickerEnabled`, so toggling applies
without a reload and disabling dismisses an open picker. When enabled,
`diff/DiffFilePicker.tsx` makes a navigable multi-file diff's header path a searchable
changed-file picker. It matches full paths case-insensitively, supports arrow keys and
Enter, restores trigger focus on selection/Escape, and dismisses on outside interaction,
host scrolling, resize, or comparison changes. Its portal stays outside clipped and
virtualized rows; single-file and non-navigable paths keep their passive presentation.

`FileBannerRow` shares the picker across Unified and Split viewers, including their
docked copies. Their parsed banner paths include off-screen and non-text files;
selection reuses `scrollToFile` and reports `onFileNavigate` to the host.
`CommitDetail` updates its navigation path without replacing the comparison or chat.
Non-virtualized navigation targets the in-flow banner, not its docked overlay.

`FileDiffPanel` uses `DiffSource.files` or its workspace/source-keyed lazy file list,
then calls `onNavigateToFile(path, 'first')`. Stale file-list responses cannot supply
another comparison's paths. Its header keeps the filename visible while directories
clip first; Ctrl/Cmd+click opens the source file in a unified-panel file tab when
`UnifiedPanelHostProvider` hosts the diff, independently of picker availability.

### Cherry-pick

Same-clone: the commit context menu opens `BranchPickerModal` as a local-branch
selector and sends hashes **oldest-first** through
`client.git.cherryPick(..., { hashes, targetBranch })`. Server dirty/conflict errors
show in the tab action banner; success refreshes and leaves the user on the original
branch after the server switches back.

Cross-clone (always available):
`CrossCloneCherryPickModal` on the single- and multi-commit menus takes `commits[]`
ordered oldest-first via `orderOldestFirst`. It lists current-CoC registered workspaces
plus online registered remote-CoC workspaces through typed workspace/git-info clients,
keeps only clones of the source repository (`isSameRepoClone` from
`@plusplusoneplusplus/forge/git/repo-identity`: equal case-insensitive normalized
origins, or equal repo names when either side has no remote) and hides the rest with
no reveal toggle, groups the survivors by normalized remote URL, recommends
same-remote clones, labels each target with its CoC server (badge: `Same remote` or
`Remote unknown`), and requires explicit opt-in to stash a dirty target. The range exports as **one
concatenated `git am` mailbox**; the modal reports the applied count and names the
conflicting commit on a mid-range conflict. Local targets call
`git.exportCommitPatches` + `git.applyCommitPatch`; remote targets call the initiating
server's `servers.cherryPickTransfer` orchestrator with `source.commitHashes`.

The same-repo rule is enforced server-side too, so the API cannot be bypassed:
`/git/patch/export` reports `normalizedSourceRemoteUrl` **and** `sourceRepoName`, and
`/git/patch/apply` resolves the target's own identity and rejects anything that is not a
clone of the source with `400 { error, code: 'repo-mismatch' }` before preflight, `git am`,
or any stash. A request carrying no source identity is rejected the same way — there is no
override flag. `cherryPickTransfer` forwards `sourceRepoName` and propagates the 400 with
its code intact.

## Git worktree execution

`features.gitWorktreeExecution` (disabled by default) adds
`shared/WorktreeLaunchControls.tsx` to the launch dialogs
(`shared/RalphLaunchDialog.tsx`, `features/chat/RalphStartPanel.tsx`,
`features/work-items/WorkItemExecuteDialog.tsx`): an isolated-worktree checkbox, an
optional base ref/SHA field (empty defaults to `HEAD`), and the
uncommitted-source-changes warning. State is in `useWorktreeLaunchControls({ open })`;
per-target support comes from `useWorktreeCapability(apiBase, { enabled })` reading the
target's `/config/runtime`, so a remote target that does not advertise support disables
the option. The control renders nothing when the flag is off, the target lacks
capability, or the workspace is not a Git repo. Checked, it adds
`worktree: { enabled: true, baseRef? }` to the launch body.

`shared/WorktreeChip.tsx` (branch, base, status, copyable path) shows post-launch on
the Ralph session detail (`RalphWorkflowPane` header, `session.worktree`) and the Work
Item execution-history entry (`WorkItemDetail`, `execution.worktree` — see
[work-items.md](work-items.md)). Its opt-in cleanup affordance
(`onCleanup`/`canCleanup`/`cleanupError`, only for `status === 'active'`,
`window.confirm`-gated) is driven by `shared/useWorktreeCleanup.ts`.

`features/git/working-tree/WorktreeList.tsx` renders under the Git tab —
workspace-scoped, collapsible, only when the flag is on and ≥1 record exists — listing
each worktree with its linked task/session and a Cleanup action calling
`client.git.cleanupWorktree`. Success flips the row to `cleaned` locally; a `409`
(dirty or running) surfaces the raw Git error inline and leaves the record active.
**The branch is never deleted from the UI.**

## Diff classification

Classic classify-diff toolbars call `useModalJobAiSelection()` directly and render
`features/git/diff/ClassifyDiffAiControls.tsx`, which hides the provider chip when only
one provider is selectable and shows either an effort-tier selector or the
pickable-model command picker.

`commits/CommitDetail.tsx` and the commit pop-out build the toolbar header with
`useCommitReviewHeader`: `CommitInfoSummary` (ellipsized title disclosure whose
accessible name and tooltip carry the full subject, plus SHA copy), the
`ClassifySplitButton` (main part runs classification; the icon-only caret carries
the provider/effort summary in its accessible name and tooltip, and its popover hosts
`ClassifyDiffAiControls` with the workspace-scoped selection, disabled while
running), and below-row `CommitInfoHeader` details, classification errors and
`ClassificationFilterBar`. Disclosure resets on owner, workspace or commit
changes; collapsed metadata stays out of keyboard navigation. The PR pop-out keeps
`PopOutClassificationToolbar`; `DiffViewToggle` accepts a quiet appearance.

### Commit hash switcher

When a host passes `commitPicker`, `CommitInfoSummary` renders `CommitHashPicker`: the
short hash opens a portaled dialog of recent loaded commits plus a SHA field, and the
copy button stays separate. A unique 7–40 hex prefix of a loaded commit opens locally;
otherwise `CommitDetail` adds a `getCommit` lookup on the data member through the
owner's `getGitReviewClient` route, only while `gitCommitLookup` is on. Late lookups
are discarded after close. The Git tab wires `selection.selectCommit`, so switching
publishes a commit route and never a working-tree view; other hosts omit the picker.

The picker delegates refresh to `useRepoGitData.refreshAll`, with loading and errors
visible alongside retained commits. Selection uses `reconcileSelectionAfterRefresh`:
keep a listed commit, otherwise choose the first commit or clear an empty page.
Navigation during refresh wins. Request generations discard superseded reads and
disposed-owner results before state or cache writes.

`GET /git/commits` names `upstream` only when the branch has a resolved tracking
branch (not detached), so `unpushedCount: 0` alone never means "all pushed".
`useRepoGitData.commitsUpstream` keeps that name paired with the unfiltered first page
(null for search results, unknown comparisons and another clone), and the picker's
`upstream: { name, localCount }` marks the first `localCount` rows local (filled amber
dot) and the rest pushed (hollow blue dot), each with tooltip and screen-reader text.
Without it no row is marked.

Recent-commit rows are also copy-drag
commit-context sources (`picker.contextDrag`, `cursor: copy` like changed-file rows).
`RepoGitDetailPane` builds it with `useCommitContextPayloadBuilder`, the same
owner/workspace-name logic as commit list rows, so a member or remote clone keeps its
concrete `sourceRoutingRef` and an unresolved remote owner leaves rows click-only.
Click still selects and closes the menu; a drag does neither.

Categories: `logic`, `mechanical`, `test`, `simple`, `generated`; `simple` is
low-attention by default. PR and commit pop-out file rails show category badges plus a
critical marker, and their selected-file unified diff views render test fidelity
comments, logic summaries, and critical usage/call-stack evidence near each classified
hunk. Branch-range pop-out diff UI uses the compact classification-free path.
`FileDiffPanel` reports its resolved engine through `onDiffEngineChange`;
`useFileDiffEngineState` scopes that report to file/ref identity and the global
preference. Selected Monaco files hide classification controls, rail badges,
dimming, and priority navigation; Classic fallback restores them. Overview and
mobile Classic views retain classification, and cached results and filters survive
engine switches.

## Composer PR chips

`features/chat/conversation/ChatComposerPrChips.tsx` owns composer PR presentation
through `FollowUpInputArea`'s `prComposerChips` slot. Both `ChatDetail` layouts pass
the actual conversation's normalized live/persisted mode, independent of pinned
Sentinel origin context. Sentinel mode suppresses presentation and sets
`usePrChatStatusItems.pollingEnabled=false`; detection, bindings and loaded state
remain active. Other modes present associated PRs created by the chat or shipping
its authored commits. Server automation and PR surfaces outside the composer retain
their own lifecycles.

### Detection and binding

The detector itself is shared by the SPA and the server:
`@plusplusoneplusplus/forge/git/pull-request-detection` (`detectPullRequestsInToolGroup`,
`collectToolCallsFromTurns`, `syntheticRemoteUrlForDetectedPr`). It is pure
JSON/string parsing — no React, no DOM, no Node built-ins — so one copy serves both.

`usePrChatStatusItems` unions PRs detected in loaded turns with persisted bindings
looked up by `task_id` (`listChatBindingsForOrigin(originId, { taskId })`). It resolves
each PR's canonical origin via `resolveCanonicalOriginId`, upserts a binding
(`createChatBindingForOrigin`) for any freshly-detected PR so it survives reload with
the creating turn collapsed, and fetches detail per row (`getForOrigin`) into per-row
loading/ready/error state with retry. Union and origin logic live in the pure
`conversation/prChatAssociation.ts`.

Repo-group chats resolve live members from the owning server's group endpoint and
read each member's Git identity on that same server. Binding lookup, detection and
authored-commit matching run once per distinct member origin. Associations retain
the member workspace for PR detail, checks, reviewers, navigation and auto-merge;
CI repair triggers remain scoped to the group-owned conversation. Async membership
reads are discarded when the chat owner changes. Stale members are excluded.

The client path only runs while a chat is open, so it is backstopped server-side:
`ProcessLifecycleRunner`'s `finally` calls
`processes/bind-detected-pull-requests.ts`, which re-runs the same detector over the
finished conversation's turns and upserts a binding. It is scoped to the workspace
remote or live group members, keyed by the **bare** task id (no `queue_` prefix, matching what the client
writes and reads), idempotent (`INSERT OR REPLACE`), and self-swallowing — a binding
failure never fails the task. Narrow store doubles without `getDatabase`/`getConversationTurns`
are a clean no-op.

Detection requires **positive creation-tool evidence for that PR**, because
each detection is written back as a binding and so is permanent. A tool call yields at
most **one** PR — the specific created URL, not every PR URL in its output. Read-only
PR commands, connector lookups, unsuccessful tool calls (`status` failed/pending/…),
and shell output with **no command metadata** are ignored.

Accepted evidence:
- tool names ending in a delimited `create_pull_request` (native CoC and
  provider/MCP-qualified names): CoC `{success:true, url, id, provider}` results
  support GitHub and Azure DevOps (`provider: 'ado'`); GitHub connector snapshots
  use `{url, number}` and REST payloads use `{html_url, number}`. The detector reads
  object/JSON results and MCP `structuredContent`/JSON text envelopes, validates one
  canonical browser PR URL and matching identity fields, and rejects error flags,
  malformed or conflicting identities. Arguments, bodies and prose supply no evidence;
- a `gh pr create` / `az repos pr create` command, including inside a shell-interpreter
  wrapper (`bash -lc '…'`, `/bin/bash -c "…"`, `sh -c '…'`) whose quoted payload is
  unwrapped and scanned — the **last** PR URL in the result is the created one, and a
  result matching `already exists:` (a failed create printing the pre-existing PR) is
  rejected outright;


Pass `options.remoteUrl` (threaded from the chat workspace's remote through
`gatherDetectedPrsFromTurns`) to scope detections to the chat's own
`owner/repo` — normalized via `normalizeRemoteUrl`, so SSH and `.git` forms match.
`unionAssociations` independently drops any detected PR whose origin is not the chat's
own. `collectToolCallsFromTurns` merges timeline start, completion, and flat
`toolCalls` records by id within each turn: it keeps the start's creating command when
completion carries only a result, and uses the terminal status to reject failed calls.
Separate turns remain distinct because providers may restart tool-call ids on each
assistant turn.

`remoteUrl` is three-valued, and the distinction is load-bearing: `undefined` means the
chat's remote identity is **not known yet**, `null` means the workspace is known to have
**no** remote. `usePrChatStatusItems` holds `chatOriginId` empty (fetching nothing,
rendering nothing) while it is `undefined`. Collapsing the two cases resolves the origin
to `local_<workspaceId>` — an origin no PR data lives under — so the bindings lookup
queries the wrong scope, `unionAssociations` drops the chat's own detected PRs as foreign,
and `detectedPrsNeedingBinding` writes nothing.

`ChatDetail` derives it with `useWorkspaceRemoteUrl(appState.workspaces, reposCtx?.repos,
workspaceId)` (`repos/useWorkspaceRemoteUrl.ts`), which consults three sources in order,
each only when the previous is still unknown: the local workspace list
(`resolveWorkspaceRemoteUrl`), the repos list (`resolveRepoListRemoteUrl` — a row whose
`gitInfoLoading` is set stays unknown), and finally a one-shot `workspaces.gitInfo` probe
routed through `getCocClientForWorkspace`, memoized per workspace for the session. The
repos-list and probe steps are what make the PR banner work on a **remote** workspace:
`appState.workspaces` only ever holds the local server's workspaces
(`WORKSPACES_LOADED` is dispatched from `listWorkspaces()`; the aggregated remote rows
live in `repos` alone), so a chat owned by a remote clone is absent from it. The probe
only fires once the local list has loaded and still lacks the id, so local chats add no
extra request during the pre-load window.

The workspace id itself is not guaranteed to arrive as a prop: `buildChatPopOutUrl`
omits `?workspace=` when the caller has none, and the notification bell floats chats with
an optional id. `ChatDetail` resolves it once through
`resolveChatWorkspaceId(prop, processDetails, task)` (`react/utils/resolveChatWorkspaceId.ts`),
falling back to the process's own `metadata.workspaceId`, and feeds that
`effectiveWorkspaceId` to the workspace-list lookups (root path, name, `remoteUrl`) and to
both `ChatComposerPrChips` mounts. Without it a pop-out has no canonical origin at all and
every origin-scoped piece of chat chrome renders nothing, with zero requests to show for
it. Other `getCocClientForWorkspace(workspaceId)` call sites in `ChatDetail` deliberately
keep using the prop — they route requests to a specific CoC server.

### Authored-commit association

A chat that makes the commits but does not open the PR gets nothing from the union: a
separate `submit-commits-as-pr` run (usually a queued chat) creates the PR and owns the
one binding row it is allowed — `pull_request_chat_bindings` is keyed
`(workspace_id, pr_id)`, so the PR cannot be bound to a second chat.

`usePrChatStatusItems` therefore derives that association at render time and **never
persists it**. A second `runWhenIdle` effect (separate from the main pipeline, appending
to `items` instead of replacing them, and deliberately not bumping the main
`generationRef`) runs `detectCommitsInToolGroup` over the chat's own turns and joins the
result against candidate PRs in two rounds, stopping at the first match:

1. `listChatBindingsForOrigin(originId)` with **no** `taskId` — every PR some chat in
   this repo opened, newest binding first;
2. `listForOrigin(originId, { status: 'open', top: 20 })` — for PRs opened outside coc.

Candidates already associated with the chat are skipped and each round is capped at
`MAX_AUTHORED_CANDIDATES` (20). The join itself is the pure `matchAuthoredPrs` in
`prChatAssociation.ts`:

- **branch fast path** — the PR's `sourceBranch` contains one of the chat's short
  hashes (the CoC create-PR service names its branch `pr/<shortSha>-<slug>`); free,
  since it reads a detail the caller already had;
- **subject match** — `getCommitsForOrigin` (memoized per `originId:prId` for the
  session, evicted on failure) and an exact match on the whole normalized subject.
  Hashes are useless here: the create-PR service cherry-picks, so the PR's SHAs are new.
  `fixup!`/`squash!`/`--amend` commits are excluded — squashed away or rewritten.

Matches get `sources: ['authored']`. `detectedPrsNeedingBinding` still returns only
`detected` PRs, so an authored match issues **no** binding POST, and dismissing an
authored-only chip in `ChatComposerPrChips` hides it for the session with **no** DELETE
— deleting would unbind the chat that actually opened the PR. The whole scan is skipped
when the chat detected no commits, so a chat that never committed does zero extra I/O.

### Chip contents

`ComposerPrChip` (presentational) shows, per PR: the `#number` opening the provider PR
URL from detail or detection — falling back to `PullRequestDetail` via
`buildPrDetailHash` only when no provider URL exists — the title, a lifecycle badge
(`prStatusBadge`), a reviewer badge (`summarizeReviewerApprovals` over eager-loaded
origin reviewers, with a popover separating approved, waiting, and change-requested
reviewers so names stay out of the chip), a checks badge (`summarizeCheckRows` over
eager-loaded `item.checks`, tinted by worst-active status, omitted until the fetch
resolves with ≥1 check), diff counts (`mapPrDetailToCardPr`'s `diffStats` via
`parseDiffStats`, omitted with no counts), a provider link, and dismiss. Loading rows
render a skeleton; error rows show the message plus retry.

Every chip and fold row is a single non-wrapping row: controls are `shrink-0`, the
title (`flex-auto`) outranks the author (`shrink-[10]`) and both truncate. The
`.composer-pr-container` query container in `tailwind.css` compacts by pane width
in rem (so larger base text compacts earlier): ≤43.6875rem hides badge/View labels
(names stay in `aria-label`/`title`), ≤31.1875rem hides author and diff,
≤23.6875rem drops the glyphs and tightens badges. Guarded by
`test/e2e/composer-pr-chip-layout.spec.ts`.

Chips order newest-first. Dismiss hides the chip immediately **and** issues
`deleteChatBindingForOrigin(originId, prId)` (best-effort), so a dismissed PR does not
return on reload.

### Folding

Settled PRs fold so the stack cannot outgrow the textarea. The pure
`conversation/composerPrChipFold.ts` owns the split:
`partitionComposerPrChips(items, { activeCap = 3 })` sorts newest-first
(`sortNewestFirst`) and returns `{ head, folded }`:

1. Only `ready` + terminal chips fold (`isFoldableComposerPrChip`, keyed off shared
   `conversation/prTerminalStatus.ts`, also used by `PrStatusCard` and
   `prStatusFreshness`).
2. `loading` and `error` chips are pinned and never fold.
3. With nothing else expanded, the newest settled chip stays expanded, so the stack is
   never chip-less.
4. Ready open/draft chips fold past `activeCap`; a fold of fewer than two chips renders
   inline instead, since the fold row costs a row of its own.

`summarizeFoldedPrChips` tallies hidden chips into a count, a merged/closed breakdown,
the PR numbers, and up to `FOLD_DOT_LIMIT` (4) state dots for `ComposerPrFoldRow`.

Fold state is local to `ChatComposerPrChips`, defaults to closed, and is **not
persisted** — it derives from PR state, not user preference. Orthogonal to dismiss:
folding hides, dismissing unbinds, and dismiss still works on chips inside an expanded
fold.

### PR auto-fix

`usePrAutoFixTrigger` connects composer controls to the
PR-bound owner conversation. New opt-ins explicitly select `ci-and-conflicts`;
missing/`ci` scope stays CI-only and has a deliberate in-place upgrade. The compact
popover exposes persisted repair status/blockers and refreshes monitor state with
scope-checked reads. Arm/disarm remains available with green/pending checks.

Manual CI fixes call `triggers.repairCi`, using the same PR writer admission without
granting conflict authority or arming polling. In-flight repair ownership disables
manual fixes, not disarming; stopped monitors retain admitted writer receipts until
completion. Scope changes discard stale responses. All calls use
`getCocClientForWorkspace(workspaceId).triggers`, preserving remote ownership.
Unresolved context disables controls; the feature gate hides them and prevents
network calls. Monitor/prompt invariants live in [LLM tools](../llm-tools.md#create_pull_request).

### Polling and freshness

`mapPrDetailToCardPr` carries canonical `autoMerge`
(`{ enabled, state, enabledBy?, mergeMethod?, blockedReason? }`, mapped server-side
from GitHub REST `pulls.get` / ADO `autoCompleteSetBy`) and `diffStats` onto the card
PR.

`usePrChatStatusItems` eager-loads each ready row's checks (`getChecksForOrigin` once
detail resolves to `ready`, deduped via `checksStatusRef`, mapped by
`buildCheckRowsFromChecks`) and reviewers (`getReviewersForOrigin`, deduped via
`reviewersStatusRef`), and exposes `expandChecks`, `refresh(key?)`, `refreshingKeys`,
`lastUpdatedAt`, `isPolling`. `refresh()` with no key force-refreshes every row; with a
key, one. Both run silently with `{ force: true }` so rows do not flash a skeleton, and
only manually refreshed rows appear in `refreshingKeys`.

Freshness lives in the pure `conversation/prStatusFreshness.ts`.
`shouldPollPrStatusItems` is true only while some PR is non-terminal **and** has checks
pending/running, auto-merge armed/queued, or unresolved reviewer approval; it goes
false once everything is merged or closed. Because checks and reviewers are
eager-loaded, a never-expanded row with pending checks or waiting reviewers still keeps
the poll alive. `setInterval(PR_STATUS_POLL_INTERVAL_MS = 45s)` is armed only while
`isPolling`.

Force-refresh threads `{ force }` through
`getForOrigin`/`getReviewersForOrigin`/`getChecksForOrigin` to `?force=true`; the
reviewers and checks routes honour it by evicting their subresource caches, and the
detail route already evicts sub-caches.

`PrStatusCard` and its pure helpers — `describeAutoMerge` /
`autoMergeLabel` / `prProviderFromUrl`, `summarizeLifecycleStatus` /
`summarizeMergeStatus` in `prMergeStatusSummary.ts`, the
`features/pull-requests/PrChecksSummary.tsx` chips, and `prStatusFreshness.ts` — stay
exported and unit-tested but are mounted nowhere.

## Pull Requests panel tool

The right-panel add-tab menu opens the existing PR queue/detail screen for one
concrete owner. Panel-local selection and owner-qualified routes follow
[shell routing](shell.md#workspace-panel-resources). Enabled by default via `pullRequests.enabled`. Admin → Configure → Features exposes
`pullRequests.suggestions` and `pullRequests.autoClassifyTeam`, both disabled by
default, through runtime config helpers.

List load, refresh, and open-by-number validation use
`client.pullRequests.listForOrigin` / `getForOrigin` against
`/api/origins/:originId/pull-requests...`, passing selected workspace/repo metadata so
provider calls run against a concrete clone while cache identity stays the canonical
origin.

### Queue rail and filters

Filters: All, Mine, Team, Blocked, Ready, plus the optional For You pill.

**Team** reads the origin-scoped coworker roster through `coc-client` and requests
`scope=team`. The server fetches provider `scope=all`, supplements with best-effort
per-roster-member queries (`login` when present, otherwise provider id), filters by the
roster **before** pagination, and returns the filtered total. Roster chips toggle for
transient in-session narrowing, are removed through the roster API, or are extended via
a debounced combobox searching repo PR authors at
`/api/origins/:originId/pull-requests/coworker-candidates`. The count badge reflects
the server-filtered loaded set, so roster matches beyond the current page appear after
Load more.

The rail's open-by-number/URL input validates through the origin PR detail API, records
opens at `/api/origins/:originId/pull-requests/recent-opened`, and lists them in a
recently-opened list using the same overview navigation path. Entries are removable via
the recent-opened DELETE API and drop automatically when opening one returns a
confirmed 404.

Queue rows use server-enriched provider/git diff stats for file count, review-minute
estimates, and deterministic risk tiers: **low** below 200 changed lines, **medium**
200–800, **high** above 800. Missing diff stats render unavailable queue metadata
rather than mock data.

### Server-side cache

The PR list route is backed by a server-side cache that can be proactively warmed for
the active workspace. Background warming reuses the tab's provider list and diff-stat
enrichment path, refreshes the default `open`/`mine` list without clearing stale data
on failure, and reads cached suggestions when PR suggestions are enabled.

### Team auto-classification

With Pull Requests, focused diff, and Team auto-classification all enabled, PR list
load/refresh and active-workspace background warming ask the server to enqueue at most
**10** missing low-priority classifications for loaded open Team PRs having a
`headSha`, skipping cached or running ones via the origin-scoped classify-diff store
and pending markers, and reading the origin-scoped Team roster.

PR file-list and pop-out classify controls build classification keys from the selected
workspace, repo, and canonical origin, then trigger and poll
`/api/origins/:originId/classify-diff`, so on-demand classifications share state across
same-origin clones. The Team toolbar reads
`/api/origins/:originId/classify-diff/batch-status` for loaded Team PR identifiers and
shows disabled/idle/queueing/running/ready status plus cached/running/missing counts,
adding row-level badges without changing filters, grouping, ordering, or risk tiers.
Its classify-now action posts to
`/api/origins/:originId/pull-requests/team-auto-classification` with workspace/repo
metadata, so manual requests share the server cap and skip logic instead of
client-side POST loops.

### Detail, pop-outs, and suggestions

The detail overview renders a deterministic review-summary card from the PR
description, parsed/provider diff stats, checks, reviewers, and comment threads, with
findings derived from failing checks and unresolved threads.

Review pop-outs carry the selected workspace's resolved origin ID in the pop-out URL,
load title, description and head metadata through the origin detail API, and
hydrate and persist reviewed/visited file progress through
`client.pullRequests.getReviewProgressForOrigin` / `saveReviewProgressForOrigin`
against `/api/origins/:originId/pull-requests/:prId/review-progress`, passing
workspaceId/repoId metadata for pre-origin migration only. The pop-out description
uses the overview's `getPullRequestReviewSummaryText` and `PrDescription` renderer,
including its empty-description fallback. Description sections sit above selected
file diffs with bounded scrolling. Loaded titles and review identifiers stay in
the window header; target changes reset disclosure and discard stale responses.

PR file data stays origin-scoped while `workspaceId` and optional `repoId` select a
same-origin clone. Classic pop-out views call the per-file diff endpoint with
`fullContext=true`; the server tries a full-file-context git diff from PR `baseSha` to
`headSha`, fetches missing commits into that checkout, then degrades to hunk-only data
with `fullContextUnavailable: true`. Rust decodes supplied Git patch paths and selects
per-file chunks with their exact bytes. Combined and per-file hunk requests fetch
current provider bytes through the selected clone; full-context fallback uses the
same transport. Local and PR patch routes share `withPatchRequest` response lifetimes.
Abandonment cancels request-owned native tickets and full-context host/WSL patch
execution, suppresses delivery and retires listeners. Authenticated transport and
shared commit fetches finish independently; abandoned reads cannot cache PR detail
or start fallback/retry work. Rootless PR selections bracket stateless Rust processing
with signal checks. Each list refresh fetches current provider patches and maps Rust
summaries to diff statistics, including when the base moves with an unchanged head
or revision metadata is missing. Fresh list-response cache
hits reuse enriched rows; there is no separate patch-statistics cache.
The paired-content endpoint reads both snapshots
from local objects first and falls back to the user's authenticated `gh api` or
`az devops invoke`; Rust parses supplied patch metadata for decoded original paths
and file existence. Binary, symlink, and over-10MB files return no text.

PR review suggestions sit behind `pullRequests.suggestions`. The For You filter's
generate/refresh action first refreshes origin-scoped review history via
`/api/origins/:originId/pull-requests/review-history/refresh`, then ranks open PRs via
`/api/origins/:originId/pull-requests/suggestions/refresh` and caches the result under
the same origin. The UI shows inline progress, empty-state guidance, and recovery
messages for missing review history or provider errors.
