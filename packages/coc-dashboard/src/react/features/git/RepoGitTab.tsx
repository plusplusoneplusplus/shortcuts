/**
 * RepoGitTab — Git commit history tab with left/right split layout.
 *
 * Falls back to stacked vertical layout on narrow viewports (<1024px).
 *
 * The behaviour lives in focused hooks under `./repoGitTab/`:
 *   - `useRepoGitData` commits, branch range, repo state, caches, refresh
 *   - `useRepoGitSelection` right-panel routing, URL/AppContext sync, deep links
 *   - `useGitOperationActions` fetch/pull/push/rewrite/conflict actions + pollers
 *   - `useGitAutoPullController` the per-repo auto-pull setting + server status
 *   - `useGitSkillActions` skill runs, Ask AI launches, queue-backed rewrites
 *   - `buildGitContextMenuItems` the right-click menu, as a pure model and the three presentational panes
 *     (`RepoGitListPane`, `RepoGitDetailPane`, `RepoGitOverlays`). What stays here is composition: the local UI state
 *     that only the shell needs (open modals, search visibility, touch selection, context-menu position), the
 *     keyboard shortcuts, and the two layouts.
 *
 * The clone-routed `workspaceId` is passed explicitly into every hook, so all Git, queue and preferences traffic
 * targets the selected clone's server.
 */

import { useState, useEffect, useCallback, useContext, useMemo, useRef, type ComponentProps, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import type { RunResponse } from '@plusplusoneplusplus/coc-api';
import { useServerChanges } from '../../hooks/useServerChanges';
import { changeConcerns } from '../../api/serverChanges';
import { useResizablePanel } from '../../hooks/ui/useResizablePanel';
import { useMobileWorkspacePane } from '../repo-detail/mobileWorkspacePane';
import { useCloneBaseUrl, useCocClient } from '../../repos/cloneRouting';
import { lookupCloneBaseUrl } from '../../repos/cloneRegistry';
import { Spinner } from '../../ui';
import { isTouchOnly } from './commits/CommitList';
import type { GitCommitItem } from './commits/CommitList';
import { GitPanelHeader } from './GitPanelHeader';
import type { BranchPickerAnchor } from './branches/BranchPickerModal';
import { clearBranchRangeCache } from './hooks/useBranchRangeCache';
import { useApp } from '../../contexts/AppContext';
import { useReposOptional } from '../../contexts/ReposContext';
import { findRepoBySelectionId } from '../../repos/cloneIdentity';
import { useGitReviewPopOut, gitReviewPopOutKey } from '../../contexts/GitReviewPopOutContext';
import { buildGitReviewPopOutUrl } from '../../layout/Router';
import { buildFixupGroups } from './fixup-utils';
import { isEditableTarget, useScopedFindShortcut } from '../../hooks/useScopedFindShortcut';
import { popOutOpened } from '../../utils/popOutWindow';
import { matchCommitsByIdentity } from './repoGitTab/commitIdentity';
import { useTransientToast } from './repoGitTab/useTransientToast';
import { useRepoGitData } from './repoGitTab/useRepoGitData';
import { useRepoGitSelection } from './repoGitTab/useRepoGitSelection';
import { useGitOperationActions, rebindCommitChat } from './repoGitTab/useGitOperationActions';
import { useGitAutoPullController } from './repoGitTab/useGitAutoPullController';
import { useGitAutoRefresh } from './repoGitTab/useGitAutoRefresh';
import { useGitSkillActions } from './repoGitTab/useGitSkillActions';
import { buildGitContextMenuItems } from './repoGitTab/gitContextMenuModel';
import { RepoGitListPane } from './repoGitTab/RepoGitListPane';
import { RepoGitDetailPane } from './repoGitTab/RepoGitDetailPane';
import { useDirtyDetailGuard } from './repoGitTab/useDirtyDetailGuard';
import { clearGitAddressData, setGitAddressData } from '../repo-detail/unified-right-panel/gitAddressSuggestions';
import { RepoGitOverlays } from './repoGitTab/RepoGitOverlays';
import type { GitContextMenuState, PersistedGitView, RightPanelView, SkillMenuContext } from './repoGitTab/types';
import { viewIdentity } from './repoGitTab/selectionModel';
import { gitService } from './gitService';
import { tr } from '../../../i18n';
import { GitNavigatorOpenDetailContext } from '../repo-detail/unified-right-panel/gitNavigatorContext';
import { copyText } from '../../utils/format';

export { matchCommitsByIdentity } from './repoGitTab/commitIdentity';
export { buildBranchRangeSkillPrompt } from './repoGitTab/gitPrompts';

/** Debounce for the `git-changed` websocket event — bursts arrive per-file. */
const GIT_CHANGED_DEBOUNCE_MS = 500;

interface RepoGitTabProps {
    /** The workspace whose git data this panel reads and writes. */
    workspaceId: string;
    /** Concrete source clone for selection attachments. */
    sourceSelectionId?: string;
    /** Repo-group selector hosted beside the branch, including during load/error states. */
    repositorySelector?: ReactNode;
    /** Repo-group "Pull all" action, forwarded to the header's sync dropdown. */
    pullAll?: ComponentProps<typeof GitPanelHeader>['pullAll'];
    /**
     * When `'split-workspace'`, the tab renders ONLY its git list (commits + working tree + branch changes, including
     * the header stage/commit/push actions) in place and portals its detail pane into `detailContainer` (gated on
     * `detailActive`), so chat + git can feed ONE shared detail region — see `SplitWorkspacePanel`. This is the
     * default layout.
     */
    layout?: 'split-workspace';
    /** Portal target for the detail pane when `layout === 'split-workspace'`. */
    detailContainer?: HTMLElement | null;
    /**
     * Only portal the detail when this tab holds the last click — so the shared region never shows chat and git
     * detail at the same time.
     */
    detailActive?: boolean;
    /** Fired when the user clicks in the git list, so the parent marks git last-clicked. */
    onActivateDetail?: () => void;
    /**
     * Fired when the detail view changes to show something else (a new commit, file, range, or working-tree entry) or
     * is cleared, so a host can surface the portal target — e.g. open the right panel's Git tab. A refresh that
     * re-selects the same thing does not fire it.
     */
    onViewChange?: (view: RightPanelView | null) => void;
    /**
     * Whether the host still shows the detail — e.g. the right panel's Git tab is open. Going from true to false (the
     * user closed that tab) clears the selection, so the list highlight drops and the same item can reopen it. Left
     * undefined, the selection is never cleared this way.
     */
    detailOpen?: boolean;
    /**
     * A view the host persisted (e.g. in the right panel's Git tab), restored
     * by refetching once the first commit page loads — unless the URL already
     * deep-links a selection. Read at that moment only; later changes are ignored.
     */
    restoreView?: PersistedGitView | null;
    /**
     * Which host scope the detail belongs to (the right panel's selected chat). When it changes, the selection is
     * replaced by that scope's `restoreView` — or cleared when it has none — so one chat's git detail never stays on
     * screen for another. Left undefined, the selection is not scoped.
     */
    viewScopeKey?: string | null;
    /**
     * The host's reload request (the right panel Git page's Reload). Each change runs `refreshAll` while the host
     * shows this detail (`detailOpen`); the value seen at mount never does.
     */
    reloadRequest?: number;
    /**
     * Portal target inside the split panel's "Git" section header. When set (split-workspace only), the compact
     * `GitPanelHeader` toolbar renders there instead of as its own row, saving the toolbar's full height.
     */
    headerToolbarContainer?: HTMLElement | null;
    /**
     * Whether this tab is currently displayed. Hosts that keep the tab mounted behind `display: none` pass false
     * while hidden so the timed refresh pauses. Defaults to true.
     */
    active?: boolean;
    /** Host dirty report for the detail's unsaved edits (e.g. the panel Git tab's close guard). */
    onDetailDirtyChange?: (isDirty: boolean) => void;
    /** Host save registration for the detail's unsaved edits. */
    onDetailRegisterSave?: (save: (() => Promise<boolean>) | null) => void;
}

/**
 * Remounts the tab whenever the clone's resolved server changes. Every Git hook below builds its requests from the
 * client it sees on mount; keying on the route makes a late-resolving remote (aggregation finishing after first
 * paint) or a reassigned tunnel port start a fresh load against the right server instead of retrying against the page
 * origin.
 */
export function RepoGitTab(props: RepoGitTabProps) {
    const baseUrl = useCloneBaseUrl(props.workspaceId);
    return <RepoGitTabView key={baseUrl ?? 'local'} {...props} />;
}

function RepoGitTabView({ workspaceId, sourceSelectionId, repositorySelector, pullAll, layout = 'split-workspace', detailContainer, detailActive, onActivateDetail, onViewChange, detailOpen, restoreView, viewScopeKey, reloadRequest, headerToolbarContainer, active = true, onDetailDirtyChange, onDetailRegisterSave }: RepoGitTabProps) {
    const openNavigatorDetail = useContext(GitNavigatorOpenDetailContext);
    const isSplitWorkspace = layout === 'split-workspace';
    // Hoist the toolbar into the split panel's section header when a portal
    // target exists; everything in the list pane then uses the compact skin.
    const headerHoisted = isSplitWorkspace && !!headerToolbarContainer;
    // ALL Git tab data (commit list, branch range, fetch/pull/push/reset, operations, per-repo prefs, enqueue)
    // targets the selected clone's server.
    const cloneClient = useCocClient(workspaceId);
    const { state } = useApp();
    const { markPoppedOut } = useGitReviewPopOut();
    const { width: sidebarWidth } = useResizablePanel({
        initialWidth: 320,
        minWidth: 160,
        maxWidth: 600,
        storageKey: 'git-sidebar-width',
    });

    // ── Shell-local UI state ──────────────────────────────────────────────────
    const [searchVisible, setSearchVisible] = useState(false);
    const [contextMenu, setContextMenu] = useState<GitContextMenuState | null>(null);
    /** Rect of the header's branch button; the branch dropdown is open while set. */
    const [branchPickerAnchor, setBranchPickerAnchor] = useState<BranchPickerAnchor | null>(null);
    const [amendingCommit, setAmendingCommit] = useState<GitCommitItem | null>(null);
    const [rewordingCommit, setRewordingCommit] = useState<GitCommitItem | null>(null);
    const [cherryPickTarget, setCherryPickTarget] = useState<{ commits: GitCommitItem[] } | null>(null);
    const [crossCloneCherryPickCommits, setCrossCloneCherryPickCommits] = useState<GitCommitItem[]>([]);
    const [isMobileSelecting, setIsMobileSelecting] = useState(false);
    const [mobileAnchorHash, setMobileAnchorHash] = useState<string | null>(null);
    const searchInputRef = useRef<HTMLInputElement>(null);
    const panelRef = useRef<HTMLElement>(null);

    const closeContextMenu = useCallback(() => setContextMenu(null), []);
    const { toast, showToast, clearToast } = useTransientToast();

    // ── Controllers ───────────────────────────────────────────────────────────
    // Selection is created first so the data hook can reconcile against it; the
    // deep-link hydration it needs is wired back through `onInitialLoad`, and it
    // reads commits through a ref, so there is no circular render dependency.
    const selectionRef = useRef<ReturnType<typeof useRepoGitSelection> | null>(null);

    const dataSelectionBridge = useMemo(() => ({
        getView: () => selectionRef.current?.getView() ?? null,
        setView: (view: Parameters<NonNullable<typeof selectionRef.current>['setView']>[0]) =>
            selectionRef.current?.setView(view),
    }), []);

    const hydrateRef = useRef<(loaded: GitCommitItem[]) => void>(() => {});
    const onInitialLoad = useCallback((loaded: GitCommitItem[]) => hydrateRef.current(loaded), []);

    const data = useRepoGitData({ workspaceId, selection: dataSelectionBridge, onInitialLoad });
    // Keep a displayed tab current: re-run the same full refresh every 5 minutes.
    useGitAutoRefresh({ workspaceId, refreshAll: data.refreshAll, active });

    // A panel-hosted detail feeds its `coc://git` page's address suggestions.
    const branchRange = data.branchRangeData;
    const addressData = useMemo(() => ({
        commits: data.commits,
        branchRange: branchRange
            ? { commitCount: branchRange.commitCount, baseRef: branchRange.baseRef, branchName: branchRange.branchName }
            : null,
    }), [data.commits, branchRange]);
    const publishesAddressData = !!onViewChange;
    useEffect(() => {
        if (!publishesAddressData) return;
        setGitAddressData(workspaceId, addressData);
        return () => clearGitAddressData(workspaceId, addressData);
    }, [publishesAddressData, workspaceId, addressData]);

    const rawSelection = useRepoGitSelection({
        workspaceId,
        commits: data.commits,
    });
    selectionRef.current = rawSelection;

    // An edited working-tree diff asks Save / Don't Save / Cancel before a user selection replaces it. Data-driven
    // view updates go through `rawSelection` (the bridge above) and are never blocked.
    const rawView = rawSelection.view;
    const detailGuard = useDirtyDetailGuard(rawView?.type === 'working-tree-all' ? rawView.filePath ?? null : null);
    const { guard } = detailGuard;
    const handleDetailDirtyChange = useCallback((isDirty: boolean) => {
        detailGuard.onDirtyChange(isDirty);
        onDetailDirtyChange?.(isDirty);
    }, [detailGuard.onDirtyChange, onDetailDirtyChange]);
    const handleDetailRegisterSave = useCallback((save: (() => Promise<boolean>) | null) => {
        detailGuard.onRegisterSave(save);
        onDetailRegisterSave?.(save);
    }, [detailGuard.onRegisterSave, onDetailRegisterSave]);
    const guardedSelectors = useMemo(() => {
        const open = <A extends unknown[]>(fn: (...args: A) => unknown) => guard((...args: A) => {
            void fn(...args);
            openNavigatorDetail?.();
        });
        return {
            selectCommit: open(rawSelection.selectCommit),
            selectCommits: guard((commits: GitCommitItem[]) => {
                rawSelection.selectCommits(commits);
                if (commits.length) openNavigatorDetail?.();
            }),
            selectCommitFile: open(rawSelection.selectCommitFile),
            navigateToCommitFile: guard(rawSelection.navigateToCommitFile),
            selectBranchRange: open(rawSelection.selectBranchRange),
            selectBranchFile: open(rawSelection.selectBranchFile),
            navigateToBranchFile: guard(rawSelection.navigateToBranchFile),
            selectWorkingTreeFile: (filePath: string, stage: 'staged' | 'unstaged' | 'untracked') => {
                // Re-clicking the file already shown is not a navigation.
                const current = rawSelection.getView();
                if (current?.type === 'working-tree-all' && current.filePath === filePath && current.stage === stage) {
                    openNavigatorDetail?.();
                    return;
                }
                open(rawSelection.selectWorkingTreeFile)(filePath, stage);
            },
            selectWorkingTreeAll: open(rawSelection.selectWorkingTreeAll),
            selectWorkingTreeComments: open(rawSelection.selectWorkingTreeComments),
            selectBranchRangeComments: open(rawSelection.selectBranchRangeComments),
            lookupCommit: guard((sha: string) => rawSelection.lookupCommit(sha, openNavigatorDetail ?? undefined)),
        };
    }, [
        guard, rawSelection.selectCommit, rawSelection.selectCommits, rawSelection.selectCommitFile,
        rawSelection.navigateToCommitFile, rawSelection.selectBranchRange, rawSelection.selectBranchFile,
        rawSelection.navigateToBranchFile, rawSelection.selectWorkingTreeFile, rawSelection.getView,
        rawSelection.selectWorkingTreeAll, rawSelection.selectWorkingTreeComments,
        rawSelection.selectBranchRangeComments, rawSelection.lookupCommit, openNavigatorDetail,
    ]);
    const selection = { ...rawSelection, ...guardedSelectors };
    const restoreViewRef = useRef(restoreView);
    restoreViewRef.current = restoreView;
    hydrateRef.current = loaded => selection.hydrateFromInitialLoad(loaded, restoreViewRef.current);

    // An external detail host owns navigation through onViewChange; only an
    // inline mobile detail uses the Workspace push/back state.
    const mobileWorkspacePane = useMobileWorkspacePane();
    const setMobileWorkspaceDetailOpen = onViewChange ? undefined : mobileWorkspacePane?.setDetailOpen;
    const mobileWorkspaceDetailOpen = mobileWorkspacePane?.detailOpen ?? false;
    const gitView = selection.view;
    const clearSelection = selection.clearSelection;
    useEffect(() => {
        if (!setMobileWorkspaceDetailOpen || !gitView) return;
        setMobileWorkspaceDetailOpen(true);
    }, [setMobileWorkspaceDetailOpen, gitView]);
    const wasMobileWorkspaceDetailOpenRef = useRef(mobileWorkspaceDetailOpen);
    useEffect(() => {
        const wasOpen = wasMobileWorkspaceDetailOpenRef.current;
        wasMobileWorkspaceDetailOpenRef.current = mobileWorkspaceDetailOpen;
        // Only a genuine open→closed transition means "the user hit Back". A plain `!detailOpen` test would fire in
        // the same commit as the effect above and wipe the selection that just opened the detail.
        if (!setMobileWorkspaceDetailOpen || mobileWorkspaceDetailOpen || !wasOpen) return;
        clearSelection();
    }, [setMobileWorkspaceDetailOpen, mobileWorkspaceDetailOpen, clearSelection]);

    // Report what the detail shows, keyed by identity so a refresh handing back
    // a fresh commit object for the same hash stays quiet.
    const onViewChangeRef = useRef(onViewChange);
    onViewChangeRef.current = onViewChange;
    const gitViewIdentity = viewIdentity(gitView);
    const reportedViewIdentityRef = useRef('');
    useEffect(() => {
        if (gitViewIdentity === reportedViewIdentityRef.current) return;
        reportedViewIdentityRef.current = gitViewIdentity;
        onViewChangeRef.current?.(gitView);
    }, [gitViewIdentity, gitView]);

    const viewScopeKeyRef = useRef(viewScopeKey);
    const switchViewScope = selection.switchViewScope;
    useEffect(() => {
        if (viewScopeKeyRef.current === viewScopeKey) return;
        viewScopeKeyRef.current = viewScopeKey;
        switchViewScope(restoreViewRef.current ?? null);
    }, [viewScopeKey, switchViewScope]);

    // Only a genuine open→closed transition means "the host dropped the
    // detail"; a host that never opened it must not wipe a fresh selection.
    const wasDetailOpenRef = useRef(detailOpen);
    useEffect(() => {
        const wasOpen = wasDetailOpenRef.current;
        wasDetailOpenRef.current = detailOpen;
        if (wasOpen === true && detailOpen === false) clearSelection();
    }, [detailOpen, clearSelection]);

    // The host's Reload refreshes the repo whose detail it shows: the same local
    // reads as the toolbar refresh, which re-read the list and the open diff.
    const appliedReloadRef = useRef(reloadRequest);
    const refreshAll = data.refreshAll;
    useEffect(() => {
        if (appliedReloadRef.current === reloadRequest) return;
        appliedReloadRef.current = reloadRequest;
        if (detailOpen) refreshAll();
    }, [reloadRequest, detailOpen, refreshAll]);

    const sourceWorkspace = useMemo(
        () => state.workspaces.find((w: any) => w.id === workspaceId),
        [state.workspaces, workspaceId],
    );
    // `state.workspaces` lists only page-origin workspaces, so a remote clone's
    // root comes from the repos list, matched by its clone key.
    const reposList = useReposOptional()?.repos;
    const repoRoot = useMemo(() => {
        const owner = reposList ? findRepoBySelectionId(reposList, sourceSelectionId ?? workspaceId) : null;
        return (owner?.workspace ?? sourceWorkspace)?.rootPath as string | undefined;
    }, [reposList, sourceSelectionId, workspaceId, sourceWorkspace]);

    // A manual pull changes what the repo's last-run row should say, so re-read
    // the server-owned auto-pull status; the schedule itself is the server's.
    const autoPullRef = useRef<{ refreshStatus: () => void }>({ refreshStatus: () => {} });
    const onManualPull = useCallback(() => autoPullRef.current.refreshStatus(), []);

    const actions = useGitOperationActions({
        workspaceId,
        refreshAll: data.refreshAll,
        showToast,
        repoState: data.repoState,
        commits: data.commits,
        unpushedCount: data.unpushedCount,
        pendingReorder: data.pendingReorder,
        setPendingReorder: data.setPendingReorder,
        onManualPull,
    });

    const autoPull = useGitAutoPullController({ workspaceId });
    autoPullRef.current = autoPull;

    const skillActions = useGitSkillActions({
        workspaceId,
        workspaceRootPath: repoRoot,
        commits: data.commits,
        unpushedCount: data.unpushedCount,
        branchRangeData: data.branchRangeData,
        branchName: data.branchName,
        resolvedBaseRef: data.resolvedBaseRef,
        repoState: data.repoState,
        showToast,
    });

    // ── Live refresh ──────────────────────────────────────────────────────────
    // A burst of the server's `git` signals is debounced into one refresh. Commits are snapshotted
    // beforehand so a history rewrite can rebind commit-chat bindings by identity.
    const gitChangedDebounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    const prevCommitsRef = useRef<GitCommitItem[]>([]);
    const commitsRef = useRef(data.commits);
    commitsRef.current = data.commits;

    const onGitChanged = useCallback((workspaceIds: string[]) => {
            if (!changeConcerns(workspaceIds, workspaceId)) return;
            if (gitChangedDebounceRef.current) clearTimeout(gitChangedDebounceRef.current);
            gitChangedDebounceRef.current = setTimeout(() => {
                gitChangedDebounceRef.current = null;
                // Snapshot current commits before the refresh overwrites them
                prevCommitsRef.current = commitsRef.current;
                // Clear stale branch range cache so the next fetch returns current branch
                clearBranchRangeCache(workspaceId);
                data.fetchRepoState();
                Promise.all([
                    data.fetchCommits(true, 0, data.searchQuery),
                    data.fetchBranchRange(false),
                ]).then(([newCommits]) => {
                    data.markRefreshed();
                    // Heuristic rebind: match old→new commits by identity
                    const pairs = matchCommitsByIdentity(prevCommitsRef.current, newCommits as GitCommitItem[]);
                    for (const { oldHash, newHash } of pairs) {
                        rebindCommitChat(workspaceId, oldHash, newHash);
                    }
                    prevCommitsRef.current = [];
                });
                data.bumpWorkingChanges();
            }, GIT_CHANGED_DEBOUNCE_MS);
            // If we're tracking a pull job, re-fetch its status on a git change
            const pullJobId = actions.pullPoller.activeJobId();
            if (pullJobId) {
                gitService(cloneClient).getOperation({ repoId: workspaceId, id: pullJobId })
                    .then(({ operation: job }) => {
                        if (job && job.status !== 'running' && actions.pullPoller.activeJobId() === pullJobId) {
                            actions.stopPullPolling();
                            if (job.status === 'failed') {
                                actions.setActionError(job.error || tr('git.pullFailed'));
                            } else if (job.output) {
                                actions.setActionError(job.output);
                            }
                            data.refreshAll();
                        }
                    })
                    .catch(() => {});
            }
        // eslint-disable-next-line react-hooks/exhaustive-deps
        }, [workspaceId, data.fetchCommits, data.fetchBranchRange, data.fetchRepoState, data.refreshAll, data.searchQuery, actions.pullPoller, actions.stopPullPolling]);
    useServerChanges(workspaceId ? cloneClient : null, 'git', onGitChanged);

    // Never leave the debounce timer running past unmount / a workspace switch.
    useEffect(() => () => {
        if (gitChangedDebounceRef.current) clearTimeout(gitChangedDebounceRef.current);
        gitChangedDebounceRef.current = null;
    }, [workspaceId]);

    // ── Composed handlers ─────────────────────────────────────────────────────

    const handleOpenAsPopup = useCallback((commit: GitCommitItem) => {
        closeContextMenu();
        const cloneBaseUrl = sourceSelectionId === workspaceId
            ? undefined : lookupCloneBaseUrl(sourceSelectionId ?? workspaceId);
        const url = buildGitReviewPopOutUrl(workspaceId, commit.hash, cloneBaseUrl, sourceSelectionId);
        const win = window.open(url, `coc-git-review-${commit.hash}`, 'width=1200,height=800');
        if (popOutOpened(win)) {
            markPoppedOut(gitReviewPopOutKey(workspaceId, commit.hash));
        }
    }, [workspaceId, sourceSelectionId, closeContextMenu, markPoppedOut]);

    const handleMobileSelectingChange = useCallback((selecting: boolean) => {
        setIsMobileSelecting(selecting);
        if (!selecting) setMobileAnchorHash(null);
    }, []);

    const handleSwipeAction = useCallback((action: 'review' | 'ask-ai' | 'more', commitHash: string) => {
        const commit = data.commits.find(c => c.hash === commitHash);
        if (!commit) return;
        if (action === 'review') {
            selection.selectCommit(commit);
        } else if (action === 'ask-ai') {
            skillActions.askAboutCommit(commit, 'ask');
        } else if (action === 'more') {
            // Open full context menu at center of viewport
            setContextMenu({ x: window.innerWidth / 2, y: window.innerHeight / 2, type: 'commit', commit });
        }
    }, [data.commits, selection, skillActions]);

    const handleCommitContextMenu = useCallback((e: React.MouseEvent, commitHash: string) => {
        const view = selection.getView();
        if (view?.type === 'multi-commit' && view.commits.some(c => c.hash === commitHash)) {
            setContextMenu({ x: e.clientX, y: e.clientY, type: 'multi-commit', commits: view.commits });
            return;
        }
        const commit = data.commits.find(c => c.hash === commitHash);
        if (!commit) return;
        setContextMenu({ x: e.clientX, y: e.clientY, type: 'commit', commit });
    }, [data.commits, selection]);

    const handleBranchContextMenu = useCallback((e: React.MouseEvent) => {
        setContextMenu({ x: e.clientX, y: e.clientY, type: 'branch-range' });
    }, []);

    // Cherry-pick (same clone) — the picker collects the target branch, so the
    // menu action only stages the (oldest-first) commits.
    const handleOpenCherryPickToBranch = useCallback((selectedCommits: GitCommitItem[]) => {
        closeContextMenu();
        const orderedCommits = actions.orderOldestFirst(selectedCommits);
        if (orderedCommits.length === 0) return;
        actions.setActionError(null);
        setCherryPickTarget({ commits: orderedCommits });
    }, [closeContextMenu, actions]);

    const handleCherryPickToBranch = useCallback(async (targetBranch: string) => {
        if (!cherryPickTarget?.commits.length) return;
        await actions.cherryPickToBranch(cherryPickTarget.commits, targetBranch);
    }, [cherryPickTarget, actions]);

    const handleOpenCrossCloneCherryPick = useCallback((selectedCommits: GitCommitItem[]) => {
        closeContextMenu();
        const orderedCommits = actions.orderOldestFirst(selectedCommits);
        if (orderedCommits.length === 0) return;
        setCrossCloneCherryPickCommits(orderedCommits);
    }, [closeContextMenu, actions]);

    const handleCrossCloneCherryPickApplied = useCallback((response: RunResponse, target: string) => {
        data.refreshAll();
        const commitHash = response.sha;
        showToast(tr('git.cherryPickedToTargetValue', { target, value: commitHash ? ` (${commitHash.slice(0, 7)})` : '' }));
    }, [data.refreshAll, showToast]);

    const handleAmendConfirm = useCallback((title: string, body: string) => {
        const commit = amendingCommit;
        if (!commit) return;
        setAmendingCommit(null);
        void actions.amend(commit, title, body);
    }, [amendingCommit, actions]);

    const handleRewordConfirm = useCallback((title: string) => {
        const commit = rewordingCommit;
        if (!commit) return;
        setRewordingCommit(null);
        void actions.reword(commit, title);
    }, [rewordingCommit, actions]);

    const handleHardReset = useCallback((commit: GitCommitItem) => {
        closeContextMenu();
        void actions.hardReset(commit);
    }, [closeContextMenu, actions]);

    const handleDropCommit = useCallback((commit: GitCommitItem) => {
        closeContextMenu();
        void actions.dropCommit(commit);
    }, [closeContextMenu, actions]);

    const handlePushToCommit = useCallback((commit: GitCommitItem) => {
        closeContextMenu();
        void actions.pushToCommit(commit);
    }, [closeContextMenu, actions]);

    const handleSquashCommits = useCallback((selectedCommits: GitCommitItem[]) => {
        closeContextMenu();
        void skillActions.squashCommits(selectedCommits);
    }, [closeContextMenu, skillActions]);

    const handleRunSkill = useCallback((skillName: string, target: SkillMenuContext) => {
        closeContextMenu();
        skillActions.startSkillRun(skillName, target);
    }, [closeContextMenu, skillActions]);

    const handleSkillBrowserSelect = useCallback((skillName: string) => {
        const target = skillActions.skillBrowserContext;
        skillActions.closeSkillBrowser();
        if (target) skillActions.startSkillRun(skillName, target);
    }, [skillActions]);

    const handleStartMobileSelection = useCallback((commit: GitCommitItem) => {
        setIsMobileSelecting(true);
        setMobileAnchorHash(commit.hash);
        selection.selectCommits([commit]);
    }, [selection]);

    const handleExtendMobileSelection = useCallback((commit: GitCommitItem) => {
        if (!mobileAnchorHash) return;
        const anchorIdx = data.commits.findIndex(c => c.hash === mobileAnchorHash);
        const targetIdx = data.commits.findIndex(c => c.hash === commit.hash);
        if (anchorIdx === -1 || targetIdx === -1) return;
        const [start, end] = anchorIdx <= targetIdx ? [anchorIdx, targetIdx] : [targetIdx, anchorIdx];
        selection.selectCommits(data.commits.slice(start, end + 1));
    }, [mobileAnchorHash, data.commits, selection]);

    const handleBranchSwitched = useCallback((newBranch: string) => {
        data.setBranchName(newBranch);
        setBranchPickerAnchor(null);
        data.reloadAfterBranchSwitch();
    }, [data]);

    // ── Context menu ──────────────────────────────────────────────────────────
    // Compute fixup groups for the context menu "Rebase autosquash" option
    const fixupGroupsForMenu = useMemo(() => buildFixupGroups(data.commits), [data.commits]);

    const contextMenuItems = useMemo(() => buildGitContextMenuItems({
        menu: contextMenu,
        commits: data.commits,
        unpushedCount: data.unpushedCount,
        fixupGroups: fixupGroupsForMenu,
        skills: skillActions.skills,
        skillUsageMap: skillActions.commitSkillUsageMap,
        touchOnly: isTouchOnly(),
        mobileSelecting: isMobileSelecting,
        handlers: {
            selectCommit: selection.selectCommit,
            openAsPopup: handleOpenAsPopup,
            pushToCommit: handlePushToCommit,
            startAmend: setAmendingCommit,
            startReword: setRewordingCommit,
            rebaseAutosquash: () => { void actions.rebaseAutosquash(); },
            dropCommit: handleDropCommit,
            hardReset: handleHardReset,
            cherryPickToBranch: handleOpenCherryPickToBranch,
            crossCloneCherryPick: handleOpenCrossCloneCherryPick,
            squashCommits: handleSquashCommits,
            askAboutCommit: skillActions.askAboutCommit,
            askAboutCommits: skillActions.askAboutCommits,
            askAboutBranch: skillActions.askAboutBranch,
            startMobileSelection: handleStartMobileSelection,
            extendMobileSelection: handleExtendMobileSelection,
            runSkill: handleRunSkill,
            openSkillBrowser: skillActions.openSkillBrowser,
            copyToClipboard: (text: string) => { void copyText(text); },
            closeMenu: closeContextMenu,
        },
    }), [
        contextMenu, data.commits, data.unpushedCount, fixupGroupsForMenu,
        skillActions, isMobileSelecting, selection.selectCommit, handleOpenAsPopup,
        handlePushToCommit, actions, handleDropCommit, handleHardReset,
        handleOpenCherryPickToBranch, handleOpenCrossCloneCherryPick, handleSquashCommits,
        handleStartMobileSelection, handleExtendMobileSelection, handleRunSkill, closeContextMenu,
    ]);

    // ── Keyboard shortcuts ────────────────────────────────────────────────────

    // Reveal (if hidden) + focus the commit search box. Shared by the `/`
    // panel shortcut and the Ctrl+F find shortcut.
    const revealSearch = useCallback((select = false) => {
        setSearchVisible(true);
        setTimeout(() => {
            searchInputRef.current?.focus();
            if (select) searchInputRef.current?.select();
        }, 0);
    }, []);

    const hideSearch = useCallback(() => {
        setSearchVisible(false);
        data.setSearchQuery('');
    }, [data]);

    // Ctrl+F / Cmd+F reveals + focuses the (hidden-by-default) commit search box, routed by keyboard focus through
    // the shared helper. In the split-workspace layout the chat list owns body focus, so this panel only claims it
    // when standalone.
    useScopedFindShortcut(panelRef, () => revealSearch(true), { claimsBodyFocus: !isSplitWorkspace });

    // Keyboard shortcuts:
    //   - R: refresh
    //   - /: reveal + focus the commit search input
    //   - Escape: hide + clear the search when the bar is open Ignored in text-entry surfaces and Monaco (except
    //     Escape from the search box, which is handled on the input itself).
    const handlePanelKeyDown = useCallback((e: React.KeyboardEvent) => {
        if (e.defaultPrevented || e.nativeEvent.isComposing || e.keyCode === 229 || isEditableTarget(e.target)) return;
        if (e.key === 'r' || e.key === 'R') {
            e.preventDefault();
            data.refreshAll();
            return;
        }
        if (e.key === '/' && !e.metaKey && !e.ctrlKey && !e.altKey) {
            e.preventDefault();
            revealSearch(true);
            return;
        }
        if (e.key === 'Escape' && searchVisible) {
            e.preventDefault();
            hideSearch();
        }
    }, [data, revealSearch, hideSearch, searchVisible]);

    // ── Render ────────────────────────────────────────────────────────────────

    if (data.loading) {
        return (
            <>
                {repositorySelector && <div className="px-2.5 py-1.5">{repositorySelector}</div>}
                <div className="flex items-center justify-center py-8" data-testid="git-tab-loading">
                    <Spinner size="lg" />
                </div>
            </>
        );
    }

    if (data.error) {
        return (
            <div className="p-4 text-sm text-[#d32f2f] dark:text-[#f48771]" data-testid="git-tab-error">
                {repositorySelector}
                <p>{data.error}</p>
                <button
                    className="mt-2 px-3 py-1 text-xs rounded bg-[#e0e0e0] dark:bg-[#3c3c3c] text-[#333] dark:text-[#ccc] hover:opacity-80"
                    onClick={data.retry}
                    data-testid="git-tab-retry"
                >
                    {tr('common.retry')}
                </button>
            </div>
        );
    }

    const view = selection.view;
    const selectedCommitFile = view?.type === 'commit-file' ? { hash: view.hash, filePath: view.filePath } : null;
    const selectedBranchFile = view?.type === 'branch-file' ? view.filePath : null;
    const selectedWorkingTreeFile = view?.type === 'working-tree-all' ? view.filePath ?? null : null;

    const sourceWorkspaceName = reposList
        ? findRepoBySelectionId(reposList, sourceSelectionId ?? workspaceId)?.workspace?.name
        : sourceSelectionId?.startsWith('remote:') ? undefined : sourceWorkspace?.name;
    const detailPanel = (
        <RepoGitDetailPane
            attachmentDestinationId={sourceSelectionId ?? workspaceId}
            sourceWorkspaceName={sourceWorkspaceName}
            workspaceId={workspaceId}
            view={view}
            commits={data.commits}
            commitsLoading={data.loading || data.refreshing}
            commitsError={data.refreshError || data.error}
            onRefreshCommits={data.refreshAll}
            onSelectCommit={selection.selectCommit}
            onSelectBranchRange={selection.selectBranchRange}
            onSelectWorkingChanges={selection.selectWorkingTreeAll}
            unpushedCount={data.unpushedCount}
            commitsUpstream={data.commitsUpstream}
            branchRangeData={data.branchRangeData}
            branchRangeFiles={data.branchRangeFiles}
            baseMode={data.baseMode}
            onBaseModeChange={data.setBaseModeAndRefetch}
            repoRoot={repoRoot}
            hunkTarget={selection.hunkTarget}
            onBranchFileSelect={selection.selectBranchFile}
            onNavigateToBranchFile={selection.navigateToBranchFile}
            onNavigateToCommitFile={selection.navigateToCommitFile}
            onNavigateToWorkingTreeFile={selection.navigateToWorkingTreeFile}
            onWorkingTreeFileMissing={data.bumpWorkingChanges}
            onDetailDirtyChange={handleDetailDirtyChange}
            onDetailRegisterSave={handleDetailRegisterSave}
            workingChangesRefreshKey={data.workingChangesRefreshKey}
            onWorkingTreeFileSaved={data.bumpWorkingChanges}
            onAllBranchCommentsClick={selection.selectBranchRangeComments}
            onBranchAskAI={skillActions.askAboutBranch}
        />
    );

    // Toolbar (branch pill + fetch/pull/push + refresh). Rendered inline at the top of the list pane normally; when
    // the split panel provides a section header slot it's portaled there instead — as a sibling OUTSIDE the list's
    // onClickCapture wrapper, so toolbar clicks (Pull/refresh/…) don't mark git last-clicked and steal the shared
    // detail pane from the chat.
    const panelHeader = (
        <GitPanelHeader
            repositorySelector={repositorySelector}
            branch={data.branchName || 'HEAD'}
            ahead={data.ahead}
            behind={data.behind}
            refreshing={data.refreshing}
            onRefresh={data.refreshAll}
            onBranchClick={anchor => setBranchPickerAnchor({ left: anchor.left, bottom: anchor.bottom })}
            onFetch={actions.fetch}
            onPull={actions.pull}
            onPush={actions.push}
            onRebaseAutosquash={actions.rebaseAutosquash}
            fetching={actions.fetching}
            pulling={actions.pulling}
            pushing={actions.pushing}
            rebasing={actions.rebasing}
            pullAll={pullAll}
            autoPull={autoPull.autoPull}
            onAutoPullChange={autoPull.setAutoPull}
            autoPullStatus={autoPull.autoPullStatus}
            lastRefreshedAt={data.lastRefreshedAt}
            compact={headerHoisted}
        />
    );
    const hoistedHeaderPortal = headerHoisted && headerToolbarContainer
        ? createPortal(panelHeader, headerToolbarContainer)
        : null;

    const listPane = (
        <RepoGitListPane
            sourceSelectionId={sourceSelectionId}
            sourceWorkspaceName={sourceWorkspaceName}
            workspaceId={workspaceId}
            isSplitWorkspace={isSplitWorkspace}
            headerHoisted={headerHoisted}
            sidebarWidth={sidebarWidth}
            detailOpen={!!view}
            panelRef={panelRef}
            onPanelKeyDown={handlePanelKeyDown}
            header={panelHeader}
            searchVisible={searchVisible}
            searchQuery={data.searchQuery}
            searchInputRef={searchInputRef}
            onSearchQueryChange={data.setSearchQuery}
            onHideSearch={hideSearch}
            onCommitLookup={sha => { void selection.lookupCommit(sha); }}
            commitLookupLoading={selection.commitLookupLoading}
            commitLookupError={selection.commitLookupError}
            onDismissCommitLookupError={selection.clearCommitLookupError}
            behind={data.behind}
            onDefaultBranch={data.onDefaultBranch}
            refreshError={data.refreshError}
            onDismissRefreshError={() => data.setRefreshError(null)}
            actionError={actions.actionError}
            onDismissActionError={() => actions.setActionError(null)}
            branchRangeData={data.branchRangeData}
            branchRangeFiles={data.branchRangeFiles}
            baseMode={data.baseMode}
            selectedBranchFile={selectedBranchFile}
            onBranchFileSelect={selection.selectBranchFile}
            onBranchContextMenu={handleBranchContextMenu}
            onBranchRangeSelect={selection.selectBranchRange}
            workingChangesRefreshKey={data.workingChangesRefreshKey}
            onRefresh={data.refreshAll}
            selectedWorkingTreeFile={selectedWorkingTreeFile}
            onWorkingTreeFileSelect={selection.selectWorkingTreeFile}
            onAllWorkingCommentsClick={selection.selectWorkingTreeComments}
            onAllWorkingChangesClick={selection.selectWorkingTreeAll}
            repoState={data.repoState}
            onConflictResolveAI={() => { void skillActions.resolveConflictsWithAI(); }}
            onConflictContinue={() => { void actions.conflictContinue(); }}
            onConflictAbort={() => { void actions.conflictAbort(); }}
            pendingReorder={data.pendingReorder}
            onApplyReorder={() => { void actions.applyReorder(); }}
            onCancelReorder={actions.cancelReorder}
            commits={data.commits}
            unpushedCount={data.unpushedCount}
            selectedCommit={selection.selectedCommit}
            selectedHashes={selection.selectedHashes}
            selectedCommitFile={selectedCommitFile}
            initialCommitHash={selection.initialCommitHash}
            onSelect={selection.selectCommit}
            onMultiSelect={selection.selectCommits}
            onCommitFileSelect={selection.selectCommitFile}
            onCommitContextMenu={handleCommitContextMenu}
            onReorder={data.setPendingReorder}
            repoRoot={repoRoot}
            isMobileSelecting={isMobileSelecting}
            onMobileSelectingChange={handleMobileSelectingChange}
            onSwipeAction={handleSwipeAction}
            onOpenAsPopup={handleOpenAsPopup}
            hasMore={data.hasMore}
            isLoadingMore={data.isLoadingMore}
            onLoadMore={data.loadMore}
        />
    );

    // Modals, toasts and context menus render alongside the list and portal.
    const overlays = (
        <RepoGitOverlays
            workspaceId={workspaceId}
            branchName={data.branchName}
            contextMenu={contextMenu}
            contextMenuItems={contextMenuItems}
            onCloseContextMenu={closeContextMenu}
            toast={toast}
            onDismissToast={clearToast}
            skills={skillActions.skills}
            skillBrowserOpen={!!skillActions.skillBrowserContext}
            onSkillBrowserSelect={handleSkillBrowserSelect}
            onCloseSkillBrowser={skillActions.closeSkillBrowser}
            pendingSkillName={skillActions.pendingSkillRun?.skillName ?? null}
            pendingSkillTargetSummary={skillActions.pendingSkillTargetSummary}
            onCancelSkillRun={skillActions.cancelSkillRun}
            onConfirmSkillRun={skillActions.confirmSkillRun}
            branchPickerAnchor={branchPickerAnchor}
            onCloseBranchPicker={() => setBranchPickerAnchor(null)}
            onBranchSwitched={handleBranchSwitched}
            cherryPickOpen={cherryPickTarget !== null}
            onCloseCherryPick={() => setCherryPickTarget(null)}
            onCherryPickToBranch={handleCherryPickToBranch}
            amendingCommit={amendingCommit}
            onAmendConfirm={handleAmendConfirm}
            onCancelAmend={() => setAmendingCommit(null)}
            rewordingCommit={rewordingCommit}
            onRewordConfirm={handleRewordConfirm}
            onCancelReword={() => setRewordingCommit(null)}
            crossCloneCommits={crossCloneCherryPickCommits}
            sourceWorkspace={sourceWorkspace}
            onCloseCrossClone={() => setCrossCloneCherryPickCommits([])}
            onCrossCloneApplied={handleCrossCloneCherryPickApplied}
        />
    );

    // Split-workspace layout : render ONLY the git list in place and portal the detail pane into a parent-provided
    // container, so chat + git share ONE detail region. Only the last-clicked tab (`detailActive`) portals, so the
    // shared region never shows two panes. The shell (`SplitWorkspacePanel`) owns the width/height dividers and the
    // narrow-width fallback, so this branch keeps no resize handle or mobile split of its own.
    return (
            <>
                <div
                    className="flex flex-col h-full min-h-0 overflow-hidden"
                    data-testid="git-split-workspace-list"
                    onClickCapture={() => onActivateDetail?.()}
                >
                    {listPane}
                </div>
                {/* Hoisted toolbar portal lives OUTSIDE the capture wrapper: portaled
                    React events still bubble through the React tree, so keeping it
                    inside made every Pull/refresh click steal the shared detail pane. */}
                {hoistedHeaderPortal}
                {detailActive && detailContainer
                    ? createPortal(
                        <div
                            className="h-full flex flex-col overflow-hidden bg-white dark:bg-[#1e1e1e]"
                            data-testid="git-split-workspace-detail"
                            data-pane="detail"
                        >
                            <div className="flex-1 min-h-0 overflow-hidden">
                                {!view && selection.restoreNotFound ? (
                                    <div
                                        className="flex h-full items-center justify-center p-4 text-center text-sm text-[#848484]"
                                        data-testid="git-detail-restore-not-found"
                                    >
                                        {selection.restoreNotFound}
                                    </div>
                                ) : detailPanel}
                            </div>
                        </div>,
                        detailContainer,
                    )
                    : null}
                {overlays}
                {detailGuard.dialog}
            </>
    );
}
