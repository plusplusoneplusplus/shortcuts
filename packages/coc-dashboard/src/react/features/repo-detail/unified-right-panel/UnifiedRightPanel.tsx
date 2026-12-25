import { useFileIdentityOpen } from '../../language-servers/useFileIdentityOpen';
import type { Repo } from '@plusplusoneplusplus/coc-api';
import { decodeSegment, tokenizeHash } from '../../../layout/routePath';
/**
 * UnifiedRightPanel — the workspace's one and only right-side surface.
 *
 * Three things the shell is responsible for and the model is not:
 *
 *  - **Keep-alive.** A view is mounted the first time its tab becomes active and then stays mounted, hidden with
 *    `display:none`. That is what keeps a PTY, a scrollback, and an unsaved buffer alive across tab switches and a
 *    collapse. The flip side is just as load-bearing: a view is NOT mounted merely because its tab was restored from
 *    localStorage, so a reload never spawns a terminal the user did not ask for.
 *  - **Collapse ≠ close.** Collapsing hides the column (again `display:none`, not an unmount): tabs, drafts, and
 *    sessions all survive, and the external dock toggle reopens it. A user close that empties the strip collapses the
 *    panel unless the Search/Explorer navigator is showing; an empty panel opened on purpose keeps its "Open…" action
 *    and is never auto-created into.
 *  - **Width.** One workspace-scoped width, clamped so the central chat keeps at least `DOCK_MIN_CHAT_WIDTH`. It
 *    comes from the existing `useWorkspaceDock` controller, which also owns the header toggle's open bit — the panel
 *    does not persist a width of its own.
 *  - **The toolbar row.** Directly under the strip, and only while a file tab is active: breadcrumbs for that file
 *    plus the navigator toggle. Other kinds keep rendering their own toolbars inside their own views, with the toggle
 *    moving into the tab strip.
 *  - **The preview slot.** A single click in the tree opens into the section's one replaceable, italic preview tab;
 *    every other entry point — `+`, a chat source link, a note link, a double click — opens a permanent tab. The
 *    rules live in `unifiedPanelTabsModel`; what the shell adds is the guard, because reusing the slot destroys a
 *    buffer exactly as a close does.
 *  - **The Search/Explorer navigator.** The selected mode is pinned to the panel's right edge beside the resource
 *    view. Both bodies use the dock target, share one panel-scope width, and stay mounted after first use. The
 *    navigator can be collapsed independently of the panel and gives up width before the resource view does.
 *
 * Closing is guarded rather than immediate where a close would destroy something. A terminal tab with live sessions
 * asks before ending them; a file tab with unsaved edits raises the Explorer's own Save / Don't Save / Cancel prompt.
 * Both guards share one rule: cancel changes nothing, and an action that fails keeps the tab with a visible error
 * instead of pretending it worked.
 *
 * Resource views are reused as-is and live in `UnifiedTabView`; their own toolbars render below the strip rather than
 * portaling into it, so the strip stays the panel's only tab row. The shell keeps the per-tab dirty and error state
 * those views report, because a hidden tab's unsaved edits or failed read have to be visible in the strip rather than
 * only in the view itself.
 */

import { useBreakpoint } from '../../../hooks/ui/useBreakpoint';
import { useViewportWidth } from '../../../hooks/ui/useViewportWidth';
import { useCallback, useContext, useEffect, useMemo, useRef, useState, type MouseEvent as ReactMouseEvent, type ReactNode } from 'react';
import type { AppAction } from '../../../contexts/AppContext';
import { WorkspaceOwnerContext } from '../../../repos/workspaceOwnerContext';
import {
    chatCommitPanelTarget, gitTabOpenSource, gitTabOwnerClient, openPanelGitBranchChanges, openPanelGitCommit, type UnifiedPanelGitOpenSource,
} from './panelGitCommit';
import { cn } from '../../../ui/cn';
import { useTabBlameState, useTabDirtyAndErrorState, useTabReloadControls } from './usePanelTabStatus';
import { useDismissableMenu } from './useDismissableMenu';
import { useFileNavigationHistory } from './useFileNavigationHistory';
import { useBrowserTabShortcuts } from './useBrowserTabShortcuts';
import {
    browserTabShortcutsMac
} from './browserTabShortcuts';
import { useContainerWidth } from '../../chat/hooks/useContainerWidth';
import { useResizablePanel } from '../../../hooks/ui/useResizablePanel';
import {
    DOCK_MIN_WIDTH,
    SearchIcon,
    setWorkspaceDockExpanded,
    setWorkspaceDockOpen,
    subscribeWorkspaceDockReveal,
    useWorkspaceDockExpanded,
    type DockTarget,
} from '../WorkspaceDockToggle';
import type { WorkspaceDockController } from '../useWorkspaceDock';
import { ExplorerCloseTabsDialog } from '../explorer/ExplorerCloseTabsDialog';
import { ContentSearchPanel } from '../explorer/ContentSearchPanel';
import { ExplorerPanel } from '../explorer/ExplorerPanel';
import { QuickOpen, type QuickOpenResult } from '../explorer/QuickOpen';
import type { PaletteMode } from '../explorer/paletteQuery';
import { ExactOpen, TRUSTED_PATH_PREFIX, fileName as trustedFileName } from '../explorer/ExactOpen';
import { WORKSPACE_PREVIEW_PREFIX } from '../../../shared/file-viewer/workspacePreview';
import {
    explorerQuickOpenHasFocus,
    isExplorerQuickOpenMounted,
    quickOpenOwner,
    quickOpenShortcut,
} from './quickOpenRouting';
import { closeTabOutcome, closeTabShortcut, shouldCollapseAfterClose } from './closeTabRouting';
import { findFilterOwner, findFilterShortcut } from './findRouting';
import { returnToDiffDefinitionOrigin } from '../../git/diff/diffDefinitionReturn';
import {
    keyboardNavigationDirection,
    mouseNavigationDirection,
    panelOwnsFileNavigation,
    tabStripClaimsKey,
} from './fileNavigationRouting';
import { explorerFileTabInput } from './unifiedExplorerFiles';
import {
    UNIFIED_TREE_MIN_WIDTH,
    isUnifiedTreeVisible,
    unifiedTreeFits,
    clampUnifiedTreeWidth,
    maxUnifiedTreeWidth,
    useUnifiedPanelTree,
    setGitExplorerState,
} from './unifiedPanelTree';
import { UnifiedPanelCloseConfirm } from './UnifiedPanelCloseConfirm';
import { UnifiedPanelOpenMenu } from './UnifiedPanelOpenMenu';
import { UnifiedPanelRepoPicker } from './UnifiedPanelRepoPicker';
import { isRepoGroupWorkspaceId } from '../../../repos/virtualWorkspaceIds';
import { UnifiedPanelTabStrip } from './UnifiedPanelTabStrip';
import { UnifiedPanelToolbar } from './UnifiedPanelToolbar';
import { artifactIdOfAddress, canvasIdOfAddress, cocPageKindOf, formatCocAddress, parseCocAddress, type CocAddress, type CocPage } from './unifiedPanelAddresses';
import { GitNavigatorOpenDetailContext, onGitNavigatorDetailRequest } from './gitNavigatorContext';
import { UnifiedFileHistory } from './UnifiedFileHistory';
import { UnifiedPanelTreeToggle } from './UnifiedPanelTreeToggle';
import { unifiedToolbarBreadcrumbs } from './unifiedPanelBreadcrumbs';
import { UnifiedTabView } from './UnifiedTabView';
import { useWorkspaceSettingsOwner } from '../../repo-settings/WorkspaceSettingsHost';
import { openPanelWorkspaceResource, panelGitInput, panelNotesInput, panelWorkspaceResourceInput } from './unifiedPanelWorkspaceResources';
import { UnifiedHtmlPageTab } from './UnifiedHtmlPageTab';
import { BrowserTab } from './ServerBrowserTab';
import { closeServerBrowserPage, opensInServerBrowser } from './serverBrowser';
import { attachBrowserWebview, removeBrowserWebview } from './browserWebviewLayerStore';
import {
    browserLabelForUrl, browserOpenInput, browserSessionKey, canvasPageInput, duplicateBrowserTabInput, isSameCocPageTab, normalizeBrowserUrl,
} from './unifiedBrowserTabs';
import {
    closedBrowserTabScopeKey, recordClosedBrowserTab
} from './unifiedClosedBrowserTabs';
import {
    desktopBrowserBridge,
    OPEN_BROWSER_URL_EVENT,
    type BrowserDemoOwner,
    type OpenBrowserUrlDetail,
} from '../../../shared/file-path/browser-bridge';
import { setBrowserDemoViewingChat } from '../../../shared/file-path/browser-demo';
import { desktopHtmlPageBridge, HTML_PAGE_VIEW_PREFIX, type OpenHtmlPageDetail } from '../../../shared/file-path/html-page-bridge';
import { migrateUnifiedPanelState } from './unifiedPanelStore';
import { useUnifiedPanelTabs } from './useUnifiedPanelTabs';
import type {
    EditorModelMountContext
} from '../../../shared/file-viewer/MonacoFileEditor';
import {
    SOURCE_SPLIT_DIVIDER_WIDTH,
    SOURCE_SPLIT_RATIO_STEP,
    canSplitTab,
    clampSourceSplitRatio,
    isSourceSplitWide,
    otherSourceSplitPane,
    reconcileSourceSplit,
    sourceSplitForDrop,
    sourceSplitScopeKey,
    useSourceSplit,
    writeSourceSplit,
    type SourceSplitPane,
} from './unifiedPanelSourceSplit';
import { UnifiedSourceMirror } from './UnifiedSourceMirror';
import {
    dropReplayedNavigationEntry, navigationHistoryDestination,
    navigationReopenInput, stepNavigationHistory,
    type NavigationDirection
} from './unifiedPanelNavigationHistory';
import {
    liveTerminalSessionIds,
    terminalCloseConfirmMessage,
    terminateTerminalSessions,
    type UnifiedTerminalSession,
} from './unifiedTerminalClose';
import {
    DIRTY_CLOSE_SAVE_FAILED,
    dirtyCloseLabel,
    needsDirtyCloseConfirm,
} from './unifiedDirtyClose';
import { OPEN_PANEL_DIRECTORY_EVENT, SHOW_PANEL_EXPLORER_EVENT, type OpenPanelDirectoryDetail, type ShowPanelExplorerDetail } from './resolveChatFileLink';
import {
    WORKSPACE_SCOPE_KEY,
    unifiedTabId,
    type OpenUnifiedPreviewTabInput,
    type OpenUnifiedTabInput,
    type UnifiedPanelTab,
} from './unifiedPanelTabsModel';
import { openUnifiedPanelTab, updateUnifiedPanelState } from './unifiedPanelOpen';
import { getRepoGroup } from '../../../repos/repoGroupService';
import { gitTabSwitchSource, type UnifiedPanelGitSwitchSource } from './UnifiedPanelGitSwitchSubmenu';
import {
    activateWorkspaceRouteForBaseUrl,
    hasWorkspaceRouteForBaseUrl,
} from '../../../repos/cloneRegistry';
import { routingRefForPanelOwner } from './unifiedPanelOwnerRouting';
import { useChatAutomationChat } from './chatAutomationChats';
import { chatAutomationTabLabel, type ChatAutomationOwner } from './chatAutomationModel';
import { ChatAutomationContext, useChatAutomation, type ChatAutomationView } from './useChatAutomation';
import { createWorkingTreeFileContextPayload } from '../../chat/gitFileContext';
import { ToastContainer, useToast } from '../../../ui/Toast';
import { copyToClipboard } from '../../../utils/format';
import {
    unifiedPanelAbsoluteFilePath,
    unifiedPanelBulkCloseTargets,
    unifiedPanelFileActionAvailability,
    unifiedPanelRelativeFilePath,
    type UnifiedPanelTabMenuAction,
} from './unifiedPanelTabMenuModel';
import { tr } from '../../../../i18n';

export interface UnifiedRightPanelProps {
    /**
     * The panel's *scope*: which workspace owns its tab session, its open flag,
     * and its width — and which workspace Notes belongs to.
     */
    workspaceId: string;
    /** Concrete route for the panel scope; `null` explicitly means local. */
    routingRef?: string | null;
    /** The selected chat, or null when none is. */
    chatId?: string | null;
    /** Concrete selected conversation when a group panel shows a member chat. */
    viewingChatOwner?: BrowserDemoOwner | null;
    /** Open/width/resize + the target workspace new resources open against. */
    dock: WorkspaceDockController;
    /** Absolute root path on the scope's host, when the scope is a concrete repo. */
    workspaceRootPath?: string;
    /** Target options for repo groups; the "+" menu picks among them. */
    targets?: readonly DockTarget[];
    /**
     * Shown in place of the Explorer tree and Search when the scope has no
     * files to browse (a project with no repo or folder attached).
     */
    filesPlaceholder?: ReactNode;
    /** Whether the Explorer may write `#repos/:id/explorer/:path` (default true). */
    explorerDeepLink?: boolean;
    /** Group-owner context for group-wide Quick Open. */
    repoGroup?: {
        id: string;
        name: string;
        liveRepoCount: number;
        baseUrl?: string;
        /** Members in group order; undefined while loading. Feeds the Git tab's Switch repository submenu. */
        members?: readonly Repo[];
        /** The group's remembered Git member (`repoGroupGitMemberState`), and its setter. */
        preferredGitMemberId?: string | null;
        onPreferGitMember?: (memberId: string) => void;
    };
    /** The host's app dispatch; Git tab "Open" publishes Git routes with it and is hidden without it. */
    appDispatch?: (action: AppAction) => void;
    /**
     * Host-owned tabs shown first on the strip (the Projects view's Threads and Context). They cannot be closed or
     * moved; while one is selected its content replaces the resource view. A host with these tabs owns the panel's
     * visibility: chat switches and emptied strips never collapse it.
     */
    hostTabs?: readonly UnifiedPanelHostTab[];
    /** Renders a hide (×) button at the end of the strip. */
    onHide?: () => void;
    /**
     * The panel covers its host instead of sitting beside the chat (the Projects view below 1024px). The host then owns
     * its visibility, so opening a chat that has tabs does not hide the chat.
     */
    fullWidth?: boolean;
    /** The Git list (commits, branch changes) for a host with no left rail of its own (the Projects view). */
    gitNavigator?: ReactNode;
    /** Selects a host tab from outside the strip (e.g. "View thread" in a chat selects Threads). */
    hostActiveRequest?: { id: string; seq: number } | null;
}

export interface UnifiedPanelHostTab {
    id: string;
    label: string;
    icon?: ReactNode;
    content: ReactNode;
}

/** Basename of a workspace-relative path. */
function fileNameOf(path: string): string {
    return path.includes('/') ? path.slice(path.lastIndexOf('/') + 1) : path;
}

export function UnifiedRightPanel({
    workspaceId,
    routingRef,
    chatId = null,
    viewingChatOwner,
    dock,
    workspaceRootPath,
    targets,
    filesPlaceholder,
    explorerDeepLink = true,
    repoGroup,
    appDispatch,
    hostTabs,
    onHide,
    fullWidth = false,
    gitNavigator,
    hostActiveRequest = null,
}: UnifiedRightPanelProps) {
    const { isOpen, mode, target, maxWidth, isDragging, handleMouseDown, handleTouchStart } = dock;
    const { isMobile } = useBreakpoint();
    const viewportWidth = useViewportWidth();
    // A panel that fills the screen is as wide as the screen, whatever width the user dragged on a desktop.
    const fillsScreen = isMobile || fullWidth;
    const width = fillsScreen ? viewportWidth : dock.width;
    const { toasts, addToast, removeToast } = useToast();
    const settingsOwner = useWorkspaceSettingsOwner();
    // Every hosted chat shows its Automation tab: crons and CI auto-fix.
    // The panel reads them so the tab label carries a count.
    const automationChat = useChatAutomationChat(workspaceId, chatId);
    const automationOwner = useMemo<ChatAutomationOwner | null>(() => automationChat === null ? null : {
        ...automationChat,
        ownerRoutingRef: routingRefForPanelOwner(routingRef, automationChat.ownerWorkspaceId),
    }, [automationChat, routingRef]);
    const chatAutomation = useChatAutomation(automationOwner);
    const automationLabel = chatAutomationTabLabel(chatAutomation.summary);
    const automationTab = useMemo(() => automationOwner === null ? null : { owner: automationOwner, label: automationLabel },
        [automationOwner, automationLabel]);
    const {
        state, tabs, activeId, active, automationId, open, openBeside, openPreview, previewToReplace, promote, activate, close, move,
        updateBrowser,
    } = useUnifiedPanelTabs(workspaceId, chatId, automationTab);
    // The Automation tab is always there, so it never decides whether the dock opens or collapses.
    const userTabCount = automationId !== null && tabs.some(tab => tab.id === automationId) ? tabs.length - 1 : tabs.length;

    // Reconcile only at the chat-selection boundary. Resource entry points still reveal the panel themselves, and a
    // user may explicitly keep an empty panel open until another selection (or a reload) asks us to reconcile again.
    const hasVisibleTabsRef = useRef(userTabCount > 0);
    hasVisibleTabsRef.current = userTabCount > 0;
    const hostOwnsVisibility = (hostTabs?.length ?? 0) > 0;
    useEffect(() => {
        if (hostOwnsVisibility || fullWidth) return;
        setWorkspaceDockOpen(workspaceId, hasVisibleTabsRef.current);
    }, [workspaceId, chatId, hostOwnsVisibility, fullWidth]);
    // Which host tab is selected, or null for the resource tab `activeId`.
    const [hostActiveId, setHostActiveId] = useState<string | null>(() => hostTabs?.[0]?.id ?? null);
    const [navigatorRequested, setNavigatorRequested] = useState(false);
    const hostActive = hostActiveId !== null && (hostTabs ?? []).some(tab => tab.id === hostActiveId) ? hostActiveId : null;
    const gitActive = hostActive === null && cocPageKindOf(active?.browserUrl) === 'git';
    const [gitExplorerOpen, setGitExplorerOpen] = useState(false);
    const [gitDetailOpen, setGitDetailOpen] = useState(() => {
        const address = parseCocAddress(active?.browserUrl ?? '');
        return 'kind' in address && address.kind === 'git' && !!address.view && address.view.type !== 'branch-range';
    });
    useEffect(() => {
        if (!gitActive) setGitExplorerOpen(false);
    }, [gitActive]);
    useEffect(() => {
        setGitExplorerState(workspaceId, gitActive, gitActive && gitExplorerOpen);
    }, [workspaceId, gitActive, gitExplorerOpen]);
    useEffect(() => () => setGitExplorerState(workspaceId, false, false), [workspaceId]);
    const openGitDetail = useCallback(() => setGitDetailOpen(true), []);
    useEffect(() => onGitNavigatorDetailRequest(workspaceId, openGitDetail), [workspaceId, openGitDetail]);
    const [visitedHostTabs, setVisitedHostTabs] = useState<ReadonlySet<string>>(() => new Set());
    const requestedHostSeq = hostActiveRequest?.seq;
    const requestedHostId = hostActiveRequest?.id;
    useEffect(() => {
        if (requestedHostId !== undefined) setHostActiveId(requestedHostId);
    }, [requestedHostSeq, requestedHostId]);
    useEffect(() => {
        if (hostActive !== null && !visitedHostTabs.has(hostActive)) setVisitedHostTabs(prev => new Set(prev).add(hostActive));
    }, [hostActive, visitedHostTabs]);
    // A resource shown from elsewhere (a chat link, the "+" menu, a reveal)
    // takes over from the host tab — but a chat switch alone does not.
    const rememberedId = state.activeByScope[chatId ?? WORKSPACE_SCOPE_KEY] ?? null;
    const hostSeen = useRef({ chatId, rememberedId });
    useEffect(() => {
        const prev = hostSeen.current;
        hostSeen.current = { chatId, rememberedId };
        // The always-there Automation tab loading in is not something the user opened.
        if (prev.chatId !== chatId || rememberedId === null || rememberedId !== activeId || rememberedId === automationId) return;
        if (prev.rememberedId !== rememberedId) {
            setNavigatorRequested(false);
            if (hostOwnsVisibility) setHostActiveId(null);
        }
    }, [hostOwnsVisibility, chatId, rememberedId, activeId, automationId]);
    useEffect(() => {
        return subscribeWorkspaceDockReveal(workspaceId, () => {
            setNavigatorRequested(false);
            if (hostOwnsVisibility) setHostActiveId(null);
        });
    }, [hostOwnsVisibility, workspaceId]);
    const demoWorkspaceId = viewingChatOwner === undefined ? workspaceId : viewingChatOwner?.workspaceId;
    const demoRoutingRef = viewingChatOwner === undefined ? routingRef ?? workspaceId : viewingChatOwner?.routingRef;
    const demoProcessId = viewingChatOwner === undefined ? chatId : viewingChatOwner?.processId;
    // Leaving the exact chat/server/workspace that records a demo pauses it.
    useEffect(() => setBrowserDemoViewingChat(demoWorkspaceId && demoRoutingRef && demoProcessId
        ? { workspaceId: demoWorkspaceId, routingRef: demoRoutingRef, processId: demoProcessId } : null),
    [demoWorkspaceId, demoRoutingRef, demoProcessId]);

    // Expanded covers the workspace row; only an open panel can be expanded, and
    // closing the panel drops the flag so the next open starts at its own width.
    const expandedFlag = useWorkspaceDockExpanded(workspaceId);
    const expanded = isOpen && (fillsScreen || expandedFlag);
    useEffect(() => {
        if (!isOpen) setWorkspaceDockExpanded(workspaceId, false);
    }, [isOpen, workspaceId]);

    // Views mounted so far, by tab id. A tab enters this set when it first becomes active and stays until it is
    // closed — that is the keep-alive that holds PTYs and unsaved buffers across tab and chat switches, and the
    // "active only" entry condition is what stops a restored terminal descriptor from spawning a session nobody asked
    // for.
    const [mountedIds, setMountedIds] = useState<ReadonlySet<string>>(() => new Set());
    useEffect(() => {
        if (activeId === null || !isOpen) return;
        setMountedIds(prev => (prev.has(activeId) ? prev : new Set(prev).add(activeId)));
    }, [activeId, isOpen]);

    // The two-pane source split. It names tab ids only; the views below stay keyed by tab, so entering, resizing or
    // leaving the split never remounts a buffer. Session-only and scoped by panel storage scope plus chat.
    const splitKey = sourceSplitScopeKey(workspaceId, chatId);
    const splitKeyRef = useRef(splitKey);
    splitKeyRef.current = splitKey;
    const storedSplit = useSourceSplit(splitKey);
    const split = reconcileSourceSplit(storedSplit, tabs, active);
    const splitRef = useRef(split);
    splitRef.current = split;
    useEffect(() => {
        if (split !== storedSplit) writeSourceSplit(splitKey, split);
    }, [split, storedSplit, splitKey]);
    const viewsRef = useRef<HTMLDivElement | null>(null);
    const { width: viewsWidth } = useContainerWidth(viewsRef, { throttleMs: 0 });
    // Narrower than two minimum panes: only the focused pane (the active tab)
    // shows, and the remembered split returns once there is room again.
    const splitShown = split !== null && active?.id === split[split.focus] && isSourceSplitWide(viewsWidth);
    const splitRatio = split === null ? 0.5 : clampSourceSplitRatio(split.ratio, viewsWidth);
    const splitPaneOf = (tabId: string): SourceSplitPane | null => {
        if (!splitShown || split === null) return null;
        if (tabId === split.left) return 'left';
        return tabId === split.right ? 'right' : null;
    };
    const splitLeftBasis = `calc((100% - ${SOURCE_SPLIT_DIVIDER_WIDTH}px) * ${splitRatio})`;
    const splitLeftId = split?.left;
    const splitRightId = split?.right;
    useEffect(() => {
        if (!splitShown || !isOpen || !splitLeftId || !splitRightId) return;
        setMountedIds(prev => (prev.has(splitLeftId) && prev.has(splitRightId)
            ? prev
            : new Set(prev).add(splitLeftId).add(splitRightId)));
    }, [splitShown, isOpen, splitLeftId, splitRightId]);
    // A tree click replaces the preview slot; the pane the user is not working
    // in must never be the tab that disappears under it.
    const unfocusedSplitId = split === null ? null : split[otherSourceSplitPane(split.focus)];
    useEffect(() => {
        if (unfocusedSplitId !== null && tabs.some(tab => tab.id === unfocusedSplitId && tab.preview)) {
            promote(unfocusedSplitId);
        }
    }, [unfocusedSplitId, tabs, promote]);
    // Each file tab's live text model, so the second pane of a file shown on both sides attaches to the same buffer.
    const [sourceModels, setSourceModels] = useState<ReadonlyMap<string, EditorModelMountContext>>(() => new Map());
    const handleSourceModelChange = useCallback((tabId: string, context: EditorModelMountContext | null) => {
        setSourceModels(prev => {
            if ((prev.get(tabId) ?? null) === context) return prev;
            const next = new Map(prev);
            if (context) next.set(tabId, context);
            else next.delete(tabId);
            return next;
        });
    }, []);
    const [draggedTabId, setDraggedTabId] = useState<string | null>(null);
    const [splitDropHover, setSplitDropHover] = useState(false);
    const splitDropAvailable = canSplitTab(tabs.find(tab => tab.id === draggedTabId));
    const handleTabDragChange = useCallback((tabId: string | null) => {
        setDraggedTabId(tabId);
        setSplitDropHover(false);
    }, []);

    // Tabs whose views are live right now: mounted, and still visible from this chat. Dropping the invisible ones is
    // what makes a chat switch swap the chat-owned views without disturbing the workspace ones.
    const retainedScope = JSON.stringify([workspaceId, routingRef]);
    const retainedScopeRef = useRef(retainedScope);
    const retainedWorkTabs = useRef(new Map<string, UnifiedPanelTab>());
    const mountedTabs = useMemo(() => {
        if (retainedScopeRef.current !== retainedScope) {
            retainedWorkTabs.current.clear();
            retainedScopeRef.current = retainedScope;
        }
        const live = tabs.filter(tab => mountedIds.has(tab.id));
        for (const tab of live) {
            if (tab.kind === 'pull-requests') retainedWorkTabs.current.set(tab.id, tab);
        }
        return [...live, ...Array.from(retainedWorkTabs.current.values()).filter(tab => !live.some(item => item.id === tab.id))];
    }, [tabs, mountedIds, retainedScope]);
    // A collapsed canvas burst: the active canvas carries the switcher chip in
    // its own header, next to the title (the strip shows it otherwise).

    const targetOptions = targets ?? dock.targets;
    const workspaceOwner = useContext(WorkspaceOwnerContext);
    // A Git tab's Open submenu reads and opens on the tab's own owner; a group
    // tab without a member offers this panel's live members to choose from.
    const gitOpenSourceFor = useCallback((tab: UnifiedPanelTab): UnifiedPanelGitOpenSource | null => {
        if (!appDispatch || cocPageKindOf(tab.browserUrl) !== 'git') return null;
        const members = tab.ownerWorkspaceId === workspaceId && repoGroup
            ? targetOptions
                .filter(option => !option.disabled && !option.deprioritized && option.workspaceId !== workspaceId)
                .map(option => ({ workspaceId: option.workspaceId, label: option.label }))
            : [];
        const groupBaseUrl = repoGroup?.id === tab.ownerWorkspaceId ? repoGroup.baseUrl : undefined;
        const source = gitTabOpenSource(tab, members, appDispatch, gitTabOwnerClient(tab, workspaceOwner, groupBaseUrl));
        // An unchanged view does not refocus the Git tab, so show it explicitly.
        return { ...source, open: (owner, commit) => { activate(tab.id); source.open(owner, commit); } };
    }, [activate, appDispatch, repoGroup, targetOptions, workspaceId, workspaceOwner]);
    // A group's Git tab switches member in place from its context menu, with the
    // same rules and remembered preference as the Git toolbar's member picker.
    const gitSwitchSourceFor = useCallback((tab: UnifiedPanelTab): UnifiedPanelGitSwitchSource | null => (
        tab.ownerWorkspaceId === workspaceId && repoGroup?.onPreferGitMember
            ? gitTabSwitchSource(tab, repoGroup.members, repoGroup.preferredGitMemberId ?? null, repoGroup.onPreferGitMember)
            : null
    ), [repoGroup?.members, repoGroup?.preferredGitMemberId, repoGroup?.onPreferGitMember, workspaceId]);
    const targetLabel = useMemo(
        () => targetOptions.find(option => option.workspaceId === target)?.label,
        [targetOptions, target],
    );
    const targetRoutingRef = useMemo(
        () => routingRefForPanelOwner(routingRef, target),
        [routingRef, target],
    );
    // A web tab opened by hand belongs to the shown chat's owner: the session that chat's AI browser control is bound
    // to, so the agent can list it.
    const browserOwner = useMemo(() => {
        const ownerWorkspaceId = viewingChatOwner?.workspaceId
            ?? (viewingChatOwner === undefined && chatId ? workspaceId : target);
        const ownerRoutingRef = routingRefForPanelOwner(routingRef, ownerWorkspaceId);
        const label = targetOptions.find(option => option.workspaceId === ownerWorkspaceId)?.label;
        return {
            ownerWorkspaceId,
            ...(ownerRoutingRef === undefined ? {} : { ownerRoutingRef }),
            ...(ownerWorkspaceId !== workspaceId && label ? { repoLabel: label } : {}),
        };
    }, [viewingChatOwner, chatId, target, routingRef, targetOptions, workspaceId]);
    // The "+" menu's Git entry opens the target repo's branch changes. A group's own root names no repository, so it
    // opens the group's Git page, which shows its remembered member.
    const gitMenuTarget = useMemo(
        () => appDispatch ? chatCommitPanelTarget({ workspaceId, chatId, routingRef }, target) : null,
        [appDispatch, workspaceId, chatId, routingRef, target],
    );
    const groupRootGitAvailable = isRepoGroupWorkspaceId(workspaceId) && target === workspaceId;
    const rootPathForTab = useCallback(
        (tab: (typeof tabs)[number]) => (
            (tab.ownerRoutingRef ?? null) !== (routingRefForPanelOwner(routingRef, tab.ownerWorkspaceId) ?? null)
                ? undefined
                : tab.ownerWorkspaceId === workspaceId
                    ? workspaceRootPath
                    : targetOptions.find(option => option.workspaceId === tab.ownerWorkspaceId)?.rootPath
        ),
        [routingRef, targetOptions, workspaceId, workspaceRootPath],
    );
    const definitionPreviewOwners = useMemo(() => (
        repoGroup
            ? targetOptions
                .filter(option => !option.disabled && !option.deprioritized)
                .map(option => ({
                    workspaceId: option.workspaceId,
                    routingRef: routingRefForPanelOwner(routingRef, option.workspaceId),
                }))
            : undefined
    ), [repoGroup, targetOptions, routingRef]);

    // Pull Requests open against the dock's current target, and carry a repo label when that is not the panel's own
    // workspace (a group member or a remote clone) so two same-named tabs stay tellable apart.
    const openWorkspaceResource = useCallback((kind: 'notes' | 'pull-requests') => {
        if (kind === 'notes') {
            open(panelNotesInput({ workspaceId, routingRef: routingRef ?? null, chatId }));
            return;
        }
        open({ ...panelWorkspaceResourceInput(kind, { workspaceId: target, routingRef: targetRoutingRef ?? null, chatId }), ...(target !== workspaceId ? { repoLabel: targetLabel } : {}) });
    }, [open, workspaceId, target, targetLabel, chatId, targetRoutingRef, routingRef]);

    // ── The Search/Explorer navigator (AC-01) ──

    // Panel-level, not per-tab: the navigator width stays put across tab
    // switches, mode switches, a collapse, and a reload.
    const tree = useUnifiedPanelTree(workspaceId);
    const navigatorOpen = gitActive && mode === 'explorer' ? gitExplorerOpen : tree.state.open;

    // Bring an older persisted layout up to the current codec, once per panel scope. It runs in an effect rather than
    // in the store's read because it writes: an `explorer` tab from the previous version restores as "open the tree
    // column" instead of as a tab. Reads already tolerate the old payload, so the first render is correct either way.
    useEffect(() => {
        migrateUnifiedPanelState(workspaceId);
    }, [workspaceId]);
    // Too narrow for Explorer/Search beside the tab: they take the whole panel when asked for.
    const navigatorFillsPanel = !unifiedTreeFits(width, fillsScreen);
    const navigatorCoversPanel = navigatorRequested && navigatorOpen && navigatorFillsPanel;
    const modeColumnVisible = isUnifiedTreeVisible({ ...tree.state, open: navigatorOpen }, width, fillsScreen) || navigatorCoversPanel;
    useEffect(() => {
        if (!navigatorFillsPanel) setNavigatorRequested(false);
    }, [navigatorFillsPanel]);
    // Nothing left to show (no resource tab, no Explorer/Search column): fall back to the first host tab.
    useEffect(() => {
        if (hostOwnsVisibility && hostActive === null && activeId === null && !modeColumnVisible) setHostActiveId(hostTabs?.[0]?.id ?? null);
    }, [hostOwnsVisibility, hostActive, activeId, modeColumnVisible, hostTabs]);
    // The Explorer/Search column lives behind the host tabs, so showing it, from
    // here or from outside (a chat's folder button), leaves the host tab.
    const navigatorKey = navigatorOpen ? mode : null;
    const previousNavigatorKey = useRef(navigatorKey);
    useEffect(() => {
        const previous = previousNavigatorKey.current;
        previousNavigatorKey.current = navigatorKey;
        if (hostOwnsVisibility && navigatorKey !== null && navigatorKey !== previous) setHostActiveId(null);
    }, [hostOwnsVisibility, navigatorKey]);
    // Opens (never toggles) the Explorer navigator. `selectMode` closes the whole panel when its mode is already
    // selected, which is what the To-do tab leaves behind after hiding the tree.
    const showExplorer = useCallback((openForFile = false) => {
        if (!isOpen || mode !== 'explorer') dock.selectMode('explorer');
        setWorkspaceDockOpen(workspaceId, true);
        const returningToGit = cocPageKindOf(active?.browserUrl) === 'git';
        if (returningToGit) setGitExplorerOpen(true);
        if (!returningToGit || openForFile) tree.setOpen(true);
        setNavigatorRequested(navigatorFillsPanel);
        setHostActiveId(null);
    }, [dock, isOpen, mode, tree, active?.browserUrl, navigatorFillsPanel, workspaceId]);

    // The column's drag.
    const treeResize = useResizablePanel({
        initialWidth: tree.state.width,
        minWidth: UNIFIED_TREE_MIN_WIDTH,
        maxWidth: maxUnifiedTreeWidth(width),
        direction: 'right',
    });
    const treeDragged = useRef(false);
    useEffect(() => {
        if (treeResize.isDragging) {
            treeDragged.current = true;
            return;
        }
        if (!treeDragged.current) return;
        treeDragged.current = false;
        tree.setWidth(treeResize.width);
    }, [treeResize.isDragging, treeResize.width, tree]);

    // What the column actually renders at: the live drag width, clamped against the panel's current width so the
    // active view keeps its minimum.
    const treeWidth = clampUnifiedTreeWidth(treeResize.width, width);
    // A collapsed panel mounts no navigator yet: its tree reads and file watch
    // start when the panel first opens, then stay for the page's lifetime.
    const [mountedModes, setMountedModes] = useState<ReadonlySet<typeof mode>>(() => new Set(isOpen ? [mode] : []));
    useEffect(() => {
        if (!isOpen) return;
        setMountedModes(prev => (prev.has(mode) ? prev : new Set(prev).add(mode)));
    }, [isOpen, mode]);

    // A file picked in the tree opens a panel tab; that flow needs the close
    // guard's dirty state, so `openTreeFile` is defined with it further down.

    // ── The toolbar row (AC-02) ──

    // Breadcrumbs exist for file tabs only; every other kind brings its own toolbar. A null here removes the row and
    // moves the navigator toggle into the tab strip.
    const toolbar = useMemo(() => unifiedToolbarBreadcrumbs(active), [active]);

    // The active repo file's Git history replaces its view; the file view stays mounted
    // underneath so unsaved edits survive. Another tab, chat or a split closes it.
    const [historyTabId, setHistoryTabId] = useState<string | null>(null);
    useEffect(() => { setHistoryTabId(null); }, [activeId]);
    const historyAvailable = !splitShown && toolbar?.interactive === true;
    const historyTab = historyAvailable && active && active.id === historyTabId ? active : null;

    const { blameSupportedIds, blameShownIds, handleBlameSupport, toggleBlame } = useTabBlameState(tabs);
    const blameAvailable = toolbar?.interactive === true && !!active
        && blameSupportedIds.has(active.id);
    // A clicked blame line opens its commit in the owner's Git detail. Only a tab whose owner route matches the
    // panel's resolution for that owner can navigate; anything else stays inert rather than guess a server.
    const openBlameCommit = useCallback((tab: UnifiedPanelTab, hash: string) => {
        if (!appDispatch) return;
        if ((tab.ownerRoutingRef ?? null) !== (routingRefForPanelOwner(routingRef, tab.ownerWorkspaceId) ?? null)) return;
        const commitTarget = chatCommitPanelTarget({ workspaceId, chatId, routingRef }, tab.ownerWorkspaceId);
        if (commitTarget) openPanelGitCommit(appDispatch, commitTarget, hash);
    }, [appDispatch, workspaceId, chatId, routingRef]);

    const toggleNavigator = useCallback((next: typeof mode) => {
        if (modeColumnVisible && mode === next) {
            if (gitActive && next === 'explorer') setGitExplorerOpen(false);
            else tree.setOpen(false);
            return;
        }
        if (next === 'explorer') {
            showExplorer();
            return;
        }
        if (mode !== next) dock.selectMode(next);
        tree.setOpen(true);
        setNavigatorRequested(navigatorFillsPanel);
    }, [dock, mode, modeColumnVisible, navigatorFillsPanel, tree, gitActive, showExplorer]);
    const explorerToggle = useCallback(
        (placement: 'toolbar' | 'strip') => (
            <UnifiedPanelTreeToggle
                open={modeColumnVisible && mode === 'explorer'}
                onToggle={() => toggleNavigator('explorer')}
                placement={placement}
            />
        ),
        [mode, modeColumnVisible, toggleNavigator],
    );
    const navigatorControls = useCallback(
        (placement: 'toolbar' | 'strip') => {
            const active = modeColumnVisible && mode === 'search';
            const label = active ? tr('repoDetail.hideSearch') : tr('repoDetail.showSearch');
            return (
                <div className="flex flex-shrink-0 items-center" data-testid="unified-panel-navigator-controls">
                    <button
                        type="button"
                        aria-label={label}
                        aria-pressed={active}
                        title={label}
                        data-testid="unified-panel-search-toggle"
                        data-placement={placement}
                        onClick={() => toggleNavigator('search')}
                        className={cn(
                            'flex flex-shrink-0 cursor-pointer items-center justify-center border-none bg-transparent p-0',
                            'text-[#616161] hover:text-[#1f1f1f] focus-visible:outline-none focus-visible:ring-1',
                            'focus-visible:ring-inset focus-visible:ring-[#5b4bdb] dark:text-[#9d9d9d] dark:hover:text-white',
                            'dark:focus-visible:ring-[#8577f5]',
                            placement === 'strip'
                                ? 'h-[35px] w-8 border-l border-[#e5e5e5] dark:border-[#333]'
                                : 'tap-target h-5 w-5',
                            active && 'text-[#5b4bdb] dark:text-[#8577f5]',
                        )}
                    >
                        <SearchIcon />
                    </button>
                    {explorerToggle(placement)}
                </div>
            );
        },
        [explorerToggle, mode, modeColumnVisible, toggleNavigator],
    );

    // What the tree column should track. Breadcrumbs may browse through the active file's owner even when that is not
    // the tree on screen, but the tree highlight must stay scoped to the dock's current target: a file tab the tree
    // can show reveals it, a file tab it cannot (another clone, a trusted absolute path) drops the highlight, and any
    // other kind — or no tabs at all — leaves the tree exactly where it is.
    const trackedTreeFile = useMemo<string | null | undefined>(() => {
        if (toolbar === null) return undefined;
        return toolbar.interactive && active?.ownerWorkspaceId === target ? toolbar.path : null;
    }, [active?.ownerWorkspaceId, target, toolbar]);

    // ── File location history ──

    const {
        navigationHistoryRef, navigationControllers, pendingNavigationReason, pendingReplay, activeIdRef, tabsRef,
        setNavigationHistory, captureActiveFileLocation, prepareFileNavigation, restoreNavigationLocation,
        handleFileNavigationMount, handleFileNavigationLocation,
    } = useFileNavigationHistory(workspaceId, tabs, activeId, active?.kind);
    const fileIdentity = useFileIdentityOpen(JSON.stringify([workspaceId, routingRef, chatId]));

    const activateWithNavigation = useCallback((tabId: string) => {
        setNavigatorRequested(false);
        const target = tabsRef.current.find(tab => tab.id === tabId);
        if (tabId === activeIdRef.current) return;
        if (target?.kind === 'file') prepareFileNavigation(tabId, 'navigation');
        else captureActiveFileLocation('navigation');
        activate(tabId);
    }, [activate, captureActiveFileLocation, prepareFileNavigation, mode, tree.setOpen]);

    const openToSide = useCallback((tabId: string) => {
        const tab = tabsRef.current.find(candidate => candidate.id === tabId);
        if (!canSplitTab(tab)) return;
        const current = tabsRef.current.find(candidate => candidate.id === activeIdRef.current) ?? null;
        writeSourceSplit(splitKeyRef.current, sourceSplitForDrop(splitRef.current, current, tab));
        activateWithNavigation(tabId);
    }, [activateWithNavigation]);

    const focusSourcePane = useCallback((pane: SourceSplitPane) => {
        const current = splitRef.current;
        if (current === null || current.focus === pane) return;
        writeSourceSplit(splitKeyRef.current, { ...current, focus: pane });
        activateWithNavigation(current[pane]);
    }, [activateWithNavigation]);

    // Closing a pane ends the split only; both files stay ordinary tabs.
    const closeSourcePane = useCallback((pane: SourceSplitPane) => {
        const current = splitRef.current;
        if (current === null) return;
        writeSourceSplit(splitKeyRef.current, null);
        activateWithNavigation(current[otherSourceSplitPane(pane)]);
    }, [activateWithNavigation]);

    const setSourceSplitRatio = useCallback((ratio: number) => {
        const current = splitRef.current;
        if (current === null) return;
        const next = clampSourceSplitRatio(ratio, viewsRef.current?.clientWidth ?? 0);
        if (next !== current.ratio) writeSourceSplit(splitKeyRef.current, { ...current, ratio: next });
    }, []);
    const splitResizeCleanup = useRef<(() => void) | null>(null);
    useEffect(() => () => splitResizeCleanup.current?.(), []);
    const startSourceSplitResize = useCallback((event: ReactMouseEvent) => {
        const container = viewsRef.current;
        if (event.button !== 0 || !container) return;
        event.preventDefault();
        splitResizeCleanup.current?.();
        const onMove = (move: MouseEvent) => {
            const rect = container.getBoundingClientRect();
            const paneArea = rect.width - SOURCE_SPLIT_DIVIDER_WIDTH;
            if (paneArea > 0) setSourceSplitRatio((move.clientX - rect.left - SOURCE_SPLIT_DIVIDER_WIDTH / 2) / paneArea);
        };
        const stop = () => {
            document.removeEventListener('mousemove', onMove);
            document.removeEventListener('mouseup', stop);
            splitResizeCleanup.current = null;
        };
        document.addEventListener('mousemove', onMove);
        document.addEventListener('mouseup', stop);
        splitResizeCleanup.current = stop;
    }, [setSourceSplitRatio]);


    // Per-tab dirty / error state and reload controls, reported by the views.
    const { dirtyIds, errorIds, dirtyIdsRef, handleDirtyChange, handleErrorChange } = useTabDirtyAndErrorState(promote);
    const { reloadControls, handleReloadControl } = useTabReloadControls();
    const workspaceTabsRef = useRef(state.workspaceTabs);
    workspaceTabsRef.current = state.workspaceTabs;
    const navigateBrowser = useCallback(
        (id: string, url: string) => {
            const current = workspaceTabsRef.current.find(tab => tab.id === id);
            const address = parseCocAddress(url);
            if ('kind' in address && address.kind === 'git' && address.view) openGitDetail();
            const recordId = (address: string | undefined) => canvasIdOfAddress(address) ?? artifactIdOfAddress(address);
            const canvasId = recordId(url);
            // Staying on the same canvas or artifact keeps its title; a new page takes the address label.
            const keepLabel = canvasId !== null && canvasId === recordId(current?.browserUrl);
            updateBrowser(id, keepLabel ? { url } : { url, label: browserLabelForUrl(url) });
        },
        [updateBrowser, openGitDetail],
    );
    const followBrowserPage = useCallback(
        (id: string, page: { url: string; title: string }) =>
            updateBrowser(id, { url: page.url, label: page.title || browserLabelForUrl(page.url) }),
        [updateBrowser],
    );

    // A page's new-window link opens as another browser tab with the opener's owner and conversation, so it shares
    // the opener's site session even if the dock target moved since. An opener hidden in another conversation still
    // counts. A page an AI turn drives unseen opens its tab unseen too: no selection change, and the guest is created
    // here because the tab does not mount.
    useEffect(() => {
        const bridge = desktopBrowserBridge();
        if (!bridge) return;
        return bridge.onNewTab(({ openerViewId, viewId, url, engine, background }) => {
            const opener = workspaceTabsRef.current.find(tab => tab.kind === 'browser' && tab.resourceId === openerViewId);
            const normalized = normalizeBrowserUrl(url);
            if (!opener || !normalized.ok) return;
            const input = { ...browserOpenInput({
                ownerWorkspaceId: opener.ownerWorkspaceId,
                ownerRoutingRef: opener.ownerRoutingRef,
                chatId: opener.browserChatId ?? chatId,
                repoLabel: opener.repoLabel,
                browserChatId: opener.browserChatId ?? null,
            }, normalized.url), ...(viewId ? { resourceId: viewId } : {}), browserEngine: engine };
            if (background !== true) { open(input); return; }
            openUnifiedPanelTab(workspaceId, input, { reveal: false, activate: false });
            attachBrowserWebview(input.resourceId, normalized.url, browserSessionKey(opener), bridge, engine);
        });
    }, [chatId, open, workspaceId]);

    // A web link clicked in a chat opens as a new browser tab with the panel's
    // browser owner; a link in a resource (a canvas) names its own owner and scope.
    useEffect(() => {
        const onOpenUrl = (event: Event) => {
            const detail = (event as CustomEvent<OpenBrowserUrlDetail>).detail;
            if (!detail || detail.handled || !(desktopBrowserBridge() || opensInServerBrowser(workspaceId, detail.url))) return;
            const owner = detail.owner;
            if (owner && owner.scopeWorkspaceId !== workspaceId) return;
            const normalized = normalizeBrowserUrl(detail.url);
            if (!normalized.ok) return;
            detail.handled = true;
            if (!owner) {
                open(browserOpenInput({ ...browserOwner, chatId }, normalized.url));
            } else {
                const repoLabel = targetOptions.find(option => option.workspaceId === owner.workspaceId)?.label;
                open(browserOpenInput({
                    ownerWorkspaceId: owner.workspaceId,
                    ...(owner.routingRef === undefined ? {} : { ownerRoutingRef: owner.routingRef }),
                    chatId: owner.chatId,
                    ...(owner.workspaceId !== workspaceId && repoLabel ? { repoLabel } : {}),
                }, normalized.url));
            }
            setWorkspaceDockOpen(workspaceId, true);
        };
        window.addEventListener(OPEN_BROWSER_URL_EVENT, onOpenUrl);
        return () => window.removeEventListener(OPEN_BROWSER_URL_EVENT, onOpenUrl);
    }, [browserOwner, chatId, open, targetOptions, workspaceId]);

    useEffect(() => {
        const onOpenPage = (event: Event) => {
            const detail = (event as CustomEvent<OpenHtmlPageDetail>).detail;
            if (!detail || detail.scopeWsId !== workspaceId || !desktopHtmlPageBridge()) return;
            if (detail.chatId && detail.chatId !== chatId) return;
            detail.handled = true;
            open({
                kind: 'html-page',
                ownerWorkspaceId: detail.wsId,
                ownerRoutingRef: null,
                chatId,
                resourceId: detail.filePath,
                label: fileNameOf(detail.filePath.replace(/\\/g, '/')),
                htmlPageId: detail.pageId,
            });
            setWorkspaceDockOpen(workspaceId, true);
        };
        window.addEventListener('coc-open-html-page', onOpenPage);
        return () => window.removeEventListener('coc-open-html-page', onOpenPage);
    }, [chatId, open, workspaceId]);

    // ── Close guard (AC-05) ──

    // What each tab's `coc://terminal` page currently has running. The terminal view reports it because the tab's ✕
    // lives in the strip, outside that view — without this the panel would either kill PTYs silently or prompt about
    // a tab that holds nothing but tombstones.
    const [terminalSessions, setTerminalSessions] = useState<Record<string, readonly UnifiedTerminalSession[]>>({});
    const terminalSessionsRef = useRef(terminalSessions);
    terminalSessionsRef.current = terminalSessions;
    const handleTerminalSessions = useCallback(
        (tabId: string, sessions: readonly UnifiedTerminalSession[]) => {
            setTerminalSessions(prev => (prev[tabId] === sessions ? prev : { ...prev, [tabId]: sessions }));
        },
        [],
    );

    // Each editable buffer registers a save function here, so the unsaved-changes prompt can write the file without
    // the user visiting the tab first. A read-only tab registers nothing, which is what makes it impossible for a
    // close to attempt a write on one.
    const saveHandlers = useRef(new Map<string, () => Promise<boolean>>());
    const handleRegisterSave = useCallback(
        (tabId: string, save: (() => Promise<boolean>) | null) => {
            if (save) saveHandlers.current.set(tabId, save);
            else saveHandlers.current.delete(tabId);
        },
        [],
    );

    // A preview replacement that is waiting on the unsaved-edits prompt: the outgoing buffer has to be saved or
    // discarded before the slot can be reused, and the new file must still open once it is.
    const pendingPreviewOpen = useRef<{ tabId: string; open: () => void } | null>(null);

    const closeTab = useCallback((id: string) => {
        const tab = tabsRef.current.find(candidate => candidate.id === id);
        if (tab?.kind === 'html-page' && tab.htmlPageId) {
            removeBrowserWebview(HTML_PAGE_VIEW_PREFIX + tab.htmlPageId);
            desktopHtmlPageBridge()?.close(tab.htmlPageId);
        } else if (tab?.kind === 'browser') {
            removeBrowserWebview(tab.resourceId);
            desktopBrowserBridge()?.close(tab.resourceId);
            closeServerBrowserPage(tab.resourceId);
        }
        // Closing a pane's file ends the split and shows the other pane's file.
        const currentSplit = splitRef.current;
        const remainingPaneId = currentSplit === null || (currentSplit.left !== id && currentSplit.right !== id)
            ? null
            : currentSplit.left === id ? currentSplit.right : currentSplit.left;
        close(id);
        if (remainingPaneId !== null && remainingPaneId !== id) {
            writeSourceSplit(splitKeyRef.current, null);
            activate(remainingPaneId);
        }
        navigationControllers.current.delete(id);
        setMountedIds(prev => {
            if (!prev.has(id)) return prev;
            const next = new Set(prev);
            next.delete(id);
            return next;
        });
        setTerminalSessions(prev => {
            if (!(id in prev)) return prev;
            const next = { ...prev };
            delete next[id];
            return next;
        });
        saveHandlers.current.delete(id);
        // The tree click that was blocked on this tab's unsaved edits now gets its open, in the freed slot. Both go
        // through the same functional setter, so the close and the open compose in one tick.
        const queued = pendingPreviewOpen.current;
        if (queued !== null && queued.tabId === id) {
            pendingPreviewOpen.current = null;
            queued.open();
        }
        // No flag clearing here on purpose: closing unmounts the view, and the views report clean/ready from their
        // own unmount cleanup, so a second reset would be dead code. Verified by removing the cleanup's effect in the
        // close/reopen case rather than assumed.
    }, [activate, close]);

    const [pendingClose, setPendingClose] = useState<
        { tabId: string; workspaceId: string; sessionIds: readonly string[] } | null
    >(null);
    const [closeError, setCloseError] = useState<string | null>(null);
    const [closeBusy, setCloseBusy] = useState(false);

    // The close waiting on the unsaved-changes prompt. Kept apart from `pendingClose` because the two prompts ask
    // different questions and can never be up at the same time — a tab is either a terminal or a buffer.
    const [pendingDirty, setPendingDirty] = useState<{ tabId: string; label: string } | null>(null);
    const [dirtySaving, setDirtySaving] = useState(false);
    const [dirtyError, setDirtyError] = useState<string | null>(null);

    const bulkCloseQueue = useRef<string[]>([]);
    const drainBulkCloseRef = useRef<() => void>(() => undefined);
    const scheduleBulkCloseContinuation = useCallback(() => {
        if (bulkCloseQueue.current.length === 0) return;
        queueMicrotask(() => drainBulkCloseRef.current());
    }, []);

    // A user close that actually removed a tab, and finished any bulk queue, asks the next render to decide whether
    // the panel collapses. It is decided after the tabs update rather than here because a bulk close only settles
    // once the last queued target is gone, and a cancelled guard never gets here.
    const collapseCheckPending = useRef(false);
    // Only this deliberate path feeds Ctrl/Cmd+Shift+T; cleanup closes call
    // `closeTab` directly and never become restorable.
    const closedTabScopeKey = closedBrowserTabScopeKey(workspaceId, chatId);
    const closedTabScopeKeyRef = useRef(closedTabScopeKey);
    closedTabScopeKeyRef.current = closedTabScopeKey;
    const closeTabByUser = useCallback((id: string) => {
        const tab = tabsRef.current.find(candidate => candidate.id === id);
        if (tab) recordClosedBrowserTab(closedTabScopeKeyRef.current, tab);
        closeTab(id);
        if (bulkCloseQueue.current.length === 0) collapseCheckPending.current = true;
    }, [closeTab]);

    // The strip's ✕ and the views' own close buttons both come through here. A terminal page with nothing running
    // still closes immediately: an exited session is a tombstone, and prompting to kill a process that already ended
    // is noise.
    const beginProtectedClose = useCallback((id: string): 'closed' | 'prompted' | 'missing' => {
        const tab = tabsRef.current.find(candidate => candidate.id === id);
        if (!tab) return 'missing';
        const sessionIds = liveTerminalSessionIds(terminalSessionsRef.current[id]);
        if (sessionIds.length > 0) {
            setPendingClose({ tabId: id, workspaceId: tab.ownerWorkspaceId, sessionIds });
            setCloseError(null);
            setCloseBusy(false);
            return 'prompted';
        }
        if (needsDirtyCloseConfirm(tab, dirtyIdsRef.current.has(id))) {
            setPendingDirty({ tabId: id, label: dirtyCloseLabel(tab) });
            setDirtyError(null);
            setDirtySaving(false);
            return 'prompted';
        }
        closeTabByUser(id);
        return 'closed';
    }, [closeTabByUser]);

    const drainBulkClose = useCallback(() => {
        while (bulkCloseQueue.current.length > 0) {
            const id = bulkCloseQueue.current.shift()!;
            if (beginProtectedClose(id) === 'prompted') return;
        }
    }, [beginProtectedClose]);
    drainBulkCloseRef.current = drainBulkClose;

    const requestClose = useCallback((id: string) => {
        beginProtectedClose(id);
    }, [beginProtectedClose]);

    // Native pages own their keyboard. The bridge identifies the source view;
    // never use stale DOM focus or close a different active tab after a switch.
    useEffect(() => desktopBrowserBridge()?.onCloseRequested?.(({ viewId }) => {
        const root = panelRootRef.current;
        const activeViewId = active?.kind === 'browser' ? active.resourceId
            : active?.kind === 'html-page' ? `${HTML_PAGE_VIEW_PREFIX}${active.htmlPageId}` : null;
        if (!isOpen || !root || root.offsetParent === null || activeViewId !== viewId) return;
        if (active) requestClose(active.id);
    }), [isOpen, active, requestClose]);

    const requestBulkClose = useCallback((ids: readonly string[]) => {
        bulkCloseQueue.current = [...ids];
        drainBulkClose();
    }, [drainBulkClose]);

    useEffect(() => {
        if (!collapseCheckPending.current) return;
        collapseCheckPending.current = false;
        if (shouldCollapseAfterClose({ visibleTabCount: userTabCount, navigatorVisible: modeColumnVisible })) {
            if (hostOwnsVisibility) setHostActiveId(hostTabs?.[0]?.id ?? null);
            else if (fullWidth) onHide?.();
            else setWorkspaceDockOpen(workspaceId, false);
        }
    }, [tabs, userTabCount, modeColumnVisible, workspaceId, hostOwnsVisibility, hostTabs, fullWidth, onHide]);

    // "Reveal in Explorer" asks the tree to reveal a specific tab's file even when
    // the passive tracking above already points at it (and so would not re-fire).
    const [treeRevealRequest, setTreeRevealRequest] = useState<
        { ownerWorkspaceId: string; path: string; nonce: number; directory?: boolean } | null
    >(null);
    useEffect(() => {
        const onOpenDirectory = (event: Event) => {
            const detail = (event as CustomEvent<OpenPanelDirectoryDetail>).detail;
            if (!detail || detail.scopeWorkspaceId !== workspaceId || detail.chatId !== chatId) return;
            if ((detail.ownerRoutingRef ?? null) !== (routingRefForPanelOwner(routingRef, detail.ownerWorkspaceId) ?? null)) return;
            if (detail.ownerWorkspaceId !== target && !targetOptions.some(option =>
                option.workspaceId === detail.ownerWorkspaceId && !option.disabled)) return;
            if (!dock.setTarget(detail.ownerWorkspaceId)) {
                detail.handled = true; // A declined dirty-buffer prompt is not a routing error.
                return;
            }
            detail.handled = true;
            showExplorer();
            setTreeRevealRequest(prev => ({
                ownerWorkspaceId: detail.ownerWorkspaceId,
                path: detail.path,
                directory: true,
                nonce: (prev?.nonce ?? 0) + 1,
            }));
        };
        window.addEventListener(OPEN_PANEL_DIRECTORY_EVENT, onOpenDirectory);
        return () => window.removeEventListener(OPEN_PANEL_DIRECTORY_EVENT, onOpenDirectory);
    }, [workspaceId, chatId, routingRef, dock, showExplorer, target, targetOptions]);
    useEffect(() => {
        const onShowExplorer = (event: Event) => {
            const detail = (event as CustomEvent<ShowPanelExplorerDetail>).detail;
            if (detail.workspaceId !== workspaceId) return;
            detail.handled = true;
            if (detail.toggle && isOpen && mode === 'explorer' && modeColumnVisible) {
                if (gitActive) setGitExplorerOpen(false);
                else tree.setOpen(false);
            } else {
                showExplorer();
            }
        };
        window.addEventListener(SHOW_PANEL_EXPLORER_EVENT, onShowExplorer);
        return () => window.removeEventListener(SHOW_PANEL_EXPLORER_EVENT, onShowExplorer);
    }, [workspaceId, showExplorer, isOpen, mode, modeColumnVisible, gitActive, tree]);

    // A tab opened from a keyboard or menu gesture (a reopened or duplicated web
    // tab) takes focus in the strip once it renders.
    const [focusTabId, setFocusTabId] = useState<string | null>(null);
    useEffect(() => {
        if (focusTabId === null) return;
        setFocusTabId(null);
        Array.from(panelRootRef.current?.querySelectorAll<HTMLElement>('[role="tab"]') ?? [])
            .find(tab => tab.getAttribute('data-testid') === `unified-panel-tab-${focusTabId}`)?.focus();
    }, [focusTabId, tabs]);

    const handleTabMenuAction = useCallback((action: UnifiedPanelTabMenuAction, tabId: string) => {
        const tab = tabs.find(candidate => candidate.id === tabId);
        if (!tab) return;
        if (action === 'keep-open') {
            promote(tabId);
            return;
        }
        if (action === 'close') {
            requestClose(tabId);
            return;
        }
        if (
            action === 'close-others'
            || action === 'close-right'
            || action === 'close-saved'
            || action === 'close-all'
        ) {
            requestBulkClose(unifiedPanelBulkCloseTargets(tabs, tabId, action, dirtyIds));
            return;
        }
        if (action === 'duplicate') {
            const input = duplicateBrowserTabInput(tab, chatId);
            if (!input) {
                addToast(tr('repoDetail.thisTabCannotBeDuplicated'), 'error');
                return;
            }
            openBeside(input, tabId);
            setFocusTabId(unifiedTabId(input));
            return;
        }
        if (action === 'copy-path') {
            const path = unifiedPanelAbsoluteFilePath(tab, rootPathForTab(tab));
            if (!path) {
                addToast(tr('repoDetail.filePathIsUnavailable'), 'error');
                return;
            }
            void copyToClipboard(path).then(
                () => addToast(tr('repoDetail.pathCopied'), 'success'),
                () => addToast(tr('repoDetail.failedToCopyFilePath'), 'error'),
            );
            return;
        }
        if (tab.kind !== 'file') return;
        if (action === 'open-to-side') {
            openToSide(tabId);
            return;
        }
        if (action === 'copy-relative-path') {
            const path = unifiedPanelRelativeFilePath(tab);
            if (path) void copyToClipboard(path).catch(err => console.error('Failed to copy relative file path:', err));
            return;
        }
        if (action === 'reveal-in-explorer') {
            const path = unifiedPanelRelativeFilePath(tab);
            if (!path || !dock.setTarget(tab.ownerWorkspaceId)) return;
            showExplorer();
            setTreeRevealRequest(prev => ({
                ownerWorkspaceId: tab.ownerWorkspaceId,
                path,
                nonce: (prev?.nonce ?? 0) + 1,
            }));
        }
    }, [addToast, chatId, dirtyIds, dock, openBeside, openToSide, promote, requestBulkClose, requestClose, rootPathForTab, showExplorer, tabs]);

    // Reusing the preview slot destroys the outgoing buffer, so it goes through the same unsaved-edits guard a close
    // does. Cancel or a failed save leaves the old buffer, and the queued open is dropped with the prompt.
    const openPreviewGuarded = useCallback((input: OpenUnifiedPreviewTabInput, openIt: () => void) => {
        const outgoing = previewToReplace(input);
        if (outgoing !== null && dirtyIds.has(outgoing.id)) {
            pendingPreviewOpen.current = { tabId: outgoing.id, open: openIt };
            requestClose(outgoing.id);
            return;
        }
        openIt();
    }, [dirtyIds, previewToReplace, requestClose]);

    // Back/Forward. A destination whose tab is still visible is activated; a
    // closed one reopens as a preview in the current chat's view (VS Code).
    const navigateFileHistory = useCallback((direction: NavigationDirection): boolean => {
        const destination = navigationHistoryDestination(navigationHistoryRef.current, direction, workspaceId);
        if (destination === null) return false;

        const replay = (tabId: string, reopen: OpenUnifiedPreviewTabInput | null) => {
            const step = stepNavigationHistory(navigationHistoryRef.current, direction, workspaceId);
            if (step === null) return;
            setNavigationHistory(step.history);
            pendingNavigationReason.current = null;
            const location = { ...step.location, tabId };
            const controller = navigationControllers.current.get(tabId);
            if (reopen === null && controller && activeIdRef.current === tabId) {
                restoreNavigationLocation(location, controller);
                return;
            }
            pendingReplay.current = { ...location, direction, reopened: reopen !== null };
            if (reopen === null) activate(tabId);
            else openPreview(reopen);
        };

        if (tabsRef.current.some(tab => tab.kind === 'file' && tab.id === destination.tabId)) {
            replay(destination.tabId, null);
            return true;
        }
        const reopen = navigationReopenInput(destination, chatId);
        const commit = (path: string, signal?: AbortSignal) => {
            const input = { ...reopen, resourceId: path,
                label: path === reopen.resourceId ? reopen.label : path.split('/').pop()! };
            openPreviewGuarded(input, () => {
                if (!signal?.aborted) replay(unifiedTabId({ kind: 'file', ...input }), input);
            });
        };
        if (reopen.resourceId.startsWith(TRUSTED_PATH_PREFIX) || reopen.resourceId.startsWith(WORKSPACE_PREVIEW_PREFIX)) {
            commit(reopen.resourceId);
        } else {
            fileIdentity.open({ workspaceId: reopen.ownerWorkspaceId, routingRef: reopen.ownerRoutingRef }, reopen.resourceId,
                () => tabsRef.current.filter(tab => tab.kind === 'file'
                    && tab.ownerWorkspaceId === reopen.ownerWorkspaceId
                    && (tab.ownerRoutingRef ?? null) === (reopen.ownerRoutingRef ?? null)
                    && tab.chatId === reopen.chatId).map(tab => tab.resourceId), commit);
        }
        return true;
    }, [
        activate, chatId, openPreview, openPreviewGuarded, restoreNavigationLocation,
        setNavigationHistory, workspaceId, fileIdentity.open,
    ]);

    // A replayed file that fails to read is gone: drop its entries and keep stepping the same way. With nothing left
    // the key has already been taken — the read only fails after the keypress.
    useEffect(() => {
        const replay = pendingReplay.current;
        if (replay === null || replay.tabId !== activeId || !errorIds.has(replay.tabId)) return;
        pendingReplay.current = null;
        setNavigationHistory(dropReplayedNavigationEntry(navigationHistoryRef.current, replay.direction));
        if (replay.reopened) closeTab(replay.tabId);
        navigateFileHistory(replay.direction);
    }, [activeId, closeTab, errorIds, navigateFileHistory, setNavigationHistory]);

    // A file picked in the tree opens against the dock's target, exactly as an Explorer navigator tab's selection
    // does — same descriptor builder, so the tree column and the `+` menu file the same kind of tab.
    const openFileForOwner = useCallback(
        (
            file: { path: string; name: string; line?: number; column?: number },
            options: { preview: boolean },
            ownerWorkspaceId: string,
            ownerRoutingRef?: string | null,
            ownerLabel?: string,
            reason: 'navigation' | 'jump' = 'navigation',
        ) => {
            const commit = (resolvedPath: string, signal?: AbortSignal) => {
                const input = explorerFileTabInput({ ...file, path: resolvedPath, name: resolvedPath === file.path ? file.name : resolvedPath.split('/').pop()! }, {
                    ownerWorkspaceId,
                    ownerRoutingRef,
                    scopeWorkspaceId: workspaceId,
                    ownerLabel,
                    chatId,
                });
                if (input === null) return;
                // A double click (or any other permanent entry point) opens a normal tab; only the tree's single
                // click takes the preview slot.
                if (!options.preview) {
                    prepareFileNavigation(unifiedTabId(input), reason);
                    open(input);
                    return;
                }
                const { kind: _kind, ...previewInput } = input;
                // Reusing the slot destroys the outgoing buffer, so it goes through the same unsaved-edits guard a
                // close does.
                openPreviewGuarded(previewInput, () => {
                    if (signal?.aborted) return;
                    prepareFileNavigation(unifiedTabId({ kind: 'file', ...previewInput }), reason);
                    openPreview(previewInput);
                });
            };
            if (file.path.startsWith(TRUSTED_PATH_PREFIX)) { commit(file.path); return; }
            fileIdentity.open({ workspaceId: ownerWorkspaceId, routingRef: ownerRoutingRef }, file.path,
                () => tabsRef.current.filter(tab => tab.kind === 'file'
                    && tab.ownerWorkspaceId === ownerWorkspaceId
                    && (tab.ownerRoutingRef ?? null) === (ownerRoutingRef ?? null)
                    && tab.chatId === chatId).map(tab => tab.resourceId), commit);
        },
        [workspaceId, chatId, open, openPreview, openPreviewGuarded, prepareFileNavigation, fileIdentity.open],
    );
    const openTreeFile = useCallback(
        (
            file: { path: string; name: string; line?: number },
            options: { preview: boolean },
        ) => {
            setNavigatorRequested(false);
            openFileForOwner(file, options, target, targetRoutingRef, targetLabel);
        },
        [openFileForOwner, target, targetRoutingRef, targetLabel],
    );
    // Retained Explorer links address this panel, never a standalone page that replaces the chat list. Read on mount
    // too, so repo switches and reloads restore the owning panel even if the hash event precedes its subscription.
    const explorerRouteRef = useRef<string | null>(null);
    // The panel's own Explorer writes these routes on selection; recording them
    // stops a preview click from being replayed as a pinned deep-link open.
    const recordExplorerRoute = useCallback((hash: string) => { explorerRouteRef.current = hash; }, []);
    useEffect(() => {
        const restoreExplorer = () => {
            const { segments } = tokenizeHash(location.hash);
            if (segments[0] !== 'repos' || !segments[1] || segments[2] !== 'explorer'
                || decodeSegment(segments[1]) !== (routingRef ?? workspaceId)
                || isRepoGroupWorkspaceId(workspaceId)) {
                explorerRouteRef.current = null;
                return;
            }
            if (explorerRouteRef.current === location.hash) return;
            explorerRouteRef.current = location.hash;
            showExplorer();
            const path = decodeSegment(segments.slice(3).join('/'));
            if (!path) return;
            const name = path.split('/').pop() ?? '';
            setTreeRevealRequest(prev => ({
                ownerWorkspaceId: workspaceId, path,
                directory: !name.includes('.'), nonce: (prev?.nonce ?? 0) + 1,
            }));
            // Match the Explorer's existing deep-link file/directory convention.
            if (name.includes('.')) {
                openFileForOwner({ path, name }, { preview: false }, workspaceId, routingRef ?? null);
            }
        };
        restoreExplorer();
        window.addEventListener('hashchange', restoreExplorer);
        return () => window.removeEventListener('hashchange', restoreExplorer);
    }, [workspaceId, routingRef, showExplorer, openFileForOwner]);
    const openBreadcrumbFile = useCallback((file: { path: string; name: string }) => {
        if (!active || active.kind !== 'file') {
            return;
        }
        openFileForOwner(
            file,
            { preview: true },
            active.ownerWorkspaceId,
            active.ownerRoutingRef,
            active.repoLabel,
        );
    }, [active, openFileForOwner]);
    const openSearchMatch = useCallback((path: string, line: number) => {
        const name = path.includes('/') ? path.slice(path.lastIndexOf('/') + 1) : path;
        openTreeFile({ path, name, line }, { preview: true });
    }, [openTreeFile]);

    // ------------------------------------------------------------------
    // Quick Open (Ctrl/Cmd+P) and Exact Open (Ctrl/Cmd+O)
    // ------------------------------------------------------------------
    //
    // The panel owns these itself rather than borrowing them from the Explorer
    // in its tree column: the column is collapsible, and a collapsed column used
    // to mean no listener at all. So the shortcut works with the tree open, with
    // it closed, and with the panel showing nothing but its empty state.

    const [quickOpenVisible, setQuickOpenVisible] = useState(false);
    /** Which question the palette opens on: Ctrl+P files, Ctrl+, symbols. */
    const [paletteMode, setPaletteMode] = useState<PaletteMode>('files');
    const [exactOpenVisible, setExactOpenVisible] = useState(false);

    /**
     * A language-server jump out of an open file tab. It opens a permanent tab against the SOURCE tab's owner rather
     * than the dock's current target, so a definition found in a group member's file keeps hitting that member's
     * host, and it reuses the origin tab's repo label so the new tab reads the same way in the strip.
     */
    const openNavigationFile = useCallback(
        (
            file: { path: string; name: string; line: number; column: number; symbolCandidate?: true },
            origin: { ownerWorkspaceId: string; ownerRoutingRef?: string | null; repoLabel?: string },
        ) => {
            openFileForOwner(file, { preview: false }, origin.ownerWorkspaceId,
                origin.ownerRoutingRef, origin.repoLabel ?? (origin.ownerWorkspaceId === target ? targetLabel : undefined), 'jump');
        },
        [openFileForOwner, target, targetLabel],
    );

    /**
     * A definition that landed outside every workspace — a standard-library header, a dependency source. It opens as
     * a pinned external tab owned by the member and concrete clone whose language server produced it, because that
     * host is the only one holding the capability behind it.
     */
    const openNavigationExternal = useCallback(
        (
            source: { resourceId: string; name: string; line: number; column: number },
            origin: { ownerWorkspaceId: string; ownerRoutingRef?: string | null; repoLabel?: string },
        ) => {
            open({
                kind: 'external',
                ownerWorkspaceId: origin.ownerWorkspaceId,
                ...(origin.ownerRoutingRef === undefined ? {} : { ownerRoutingRef: origin.ownerRoutingRef }),
                chatId,
                resourceId: source.resourceId,
                label: source.name,
                ...(origin.repoLabel === undefined ? {} : { repoLabel: origin.repoLabel }),
                line: source.line,
                column: source.column,
            });
        },
        [open, chatId],
    );

    /**
     * A file picked in either dialog. Same shape as the Explorer's own `handleQuickOpenSelect`: a trusted absolute
     * path is deliberate and unwritable, so it lands as a pinned tab, and everything else takes the preview slot
     * exactly as a single click in the tree would.
     */
    const handlePanelFileSelect = useCallback((filePath: string) => {
        setQuickOpenVisible(false);
        setExactOpenVisible(false);
        // The open bit is set even when the panel is currently too narrow for `isUnifiedTreeVisible` to show the
        // column: the bit is what the user asked for, and widening the panel later brings the tree back.
        showExplorer(true);
        if (filePath.startsWith(TRUSTED_PATH_PREFIX)) {
            const name = trustedFileName(filePath.slice(TRUSTED_PATH_PREFIX.length));
            openTreeFile({ path: filePath, name }, { preview: false });
            return;
        }
        const name = filePath.includes('/') ? filePath.slice(filePath.lastIndexOf('/') + 1) : filePath;
        openTreeFile({ path: filePath, name }, { preview: true });
    }, [showExplorer, openTreeFile]);

    /** A row picked in the palette, file or symbol. */
    const handleQuickOpenSelect = useCallback(async (
        result: QuickOpenResult,
        position?: { line: number; column: number },
    ) => {
        if (!('workspaceId' in result) || !repoGroup) {
            if (position) {
                openNavigationFile(
                    { path: result.path, name: fileNameOf(result.path), ...position },
                    { ownerWorkspaceId: target, ownerRoutingRef: targetRoutingRef, repoLabel: targetLabel },
                );
                setQuickOpenVisible(false);
                return;
            }
            handlePanelFileSelect(result.path);
            return;
        }

        let latest;
        try {
            latest = await getRepoGroup(repoGroup.id, repoGroup.baseUrl);
        } catch {
            return { error: tr('repoDetail.thisRepositoryIsNoLongerAvailable2'), retry: true };
        }
        const member = latest.repos.find(candidate => candidate.id === result.workspaceId);
        if (!member || member.missing) {
            return { error: tr('repoDetail.thisRepositoryIsNoLongerAvailable2'), retry: true };
        }
        if (
            repoGroup.baseUrl &&
            !hasWorkspaceRouteForBaseUrl(result.workspaceId, repoGroup.baseUrl)
        ) {
            return { error: tr('repoDetail.thisRepositoryIsNoLongerAvailable2'), retry: true };
        }
        if (result.workspaceId !== target && dock.setTarget(result.workspaceId) === false) {
            return false;
        }
        if (repoGroup.baseUrl) {
            activateWorkspaceRouteForBaseUrl(result.workspaceId, repoGroup.baseUrl);
        }

        // Past the liveness and routing guards this pick is going to open something, so the palette is done —
        // otherwise it stays stacked over the file it just opened. The single-repo branch closes the same way.
        setQuickOpenVisible(false);
        showExplorer(true);
        const name = fileNameOf(result.path);
        if (position) {
            openNavigationFile({ path: result.path, name, ...position }, {
                ownerWorkspaceId: result.workspaceId,
                ownerRoutingRef: routingRefForPanelOwner(routingRef, result.workspaceId),
                repoLabel: result.repoName,
            });
            return;
        }
        openFileForOwner(
            { path: result.path, name },
            { preview: true },
            result.workspaceId,
            routingRefForPanelOwner(routingRef, result.workspaceId),
            result.repoName,
        );
    }, [
        openNavigationFile,
        targetRoutingRef,
        targetLabel,
        repoGroup,
        target,
        dock,
        showExplorer,
        openFileForOwner,
        handlePanelFileSelect,
        routingRef,
    ]);

    const panelRootRef = useRef<HTMLDivElement | null>(null);

    // Claimed in the CAPTURE phase, and stopped when this panel wins. That is what keeps a single keypress to a
    // single dialog: the Explorer sub-tab's own listener sits on `document` in the bubble phase, so stopping here
    // suppresses it — and it also beats Monaco, whose handlers live on the editor's own DOM, so Ctrl+P inside a code
    // buffer in this panel opens this dialog rather than Monaco's command palette.
    useEffect(() => {
        const onKeyDown = (event: KeyboardEvent) => {
            const shortcut = quickOpenShortcut(event);
            if (shortcut === null) return;
            const root = panelRootRef.current;
            const focused = document.activeElement;
            // The dialogs portal to `document.body`, so containment alone would
            // hand the panel's own open dialog back to the Explorer tab.
            const dialogOpen = quickOpenVisible || exactOpenVisible;
            const panelHasFocus = dialogOpen || (
                root !== null && focused !== null && focused !== document.body && root.contains(focused)
            );
            const owner = quickOpenOwner({
                panelOpen: isOpen,
                panelHasFocus,
                explorerMounted: isExplorerQuickOpenMounted(),
                explorerHasFocus: explorerQuickOpenHasFocus(),
                panelEligibleWhenClosed: shortcut !== 'exact' && repoGroup !== undefined,
            });
            if (owner !== 'panel') return;
            event.preventDefault();
            event.stopPropagation();
            if (shortcut === 'exact') {
                setQuickOpenVisible(false);
                setExactOpenVisible(true);
            } else {
                setExactOpenVisible(false);
                setPaletteMode(shortcut === 'goto' ? 'symbols' : 'files');
                setQuickOpenVisible(true);
            }
        };
        document.addEventListener('keydown', onKeyDown, true);
        return () => document.removeEventListener('keydown', onKeyDown, true);
    }, [isOpen, quickOpenVisible, exactOpenVisible, repoGroup]);

    // The visible Explorer navigator owns Ctrl/Cmd+F only while focus is inside that column. Capture beats
    // ExplorerPanel's bubble listener without taking the shortcut from Monaco, diffs, terminals, or panel chrome.
    useEffect(() => {
        const onKeyDown = (event: KeyboardEvent) => {
            if (findFilterShortcut(event) === null) return;
            const root = panelRootRef.current;
            const column = root?.querySelector<HTMLElement>(
                '[data-testid="unified-panel-explorer-mode"]',
            ) ?? null;
            const filter = column?.querySelector<HTMLInputElement>(
                '[data-testid="explorer-search-input"]',
            ) ?? null;
            const focused = document.activeElement;
            const outcome = findFilterOwner({
                panelOpen: isOpen,
                explorerNavigatorVisible: mode === 'explorer' && modeColumnVisible,
                focusInNavigatorColumn: column !== null
                    && focused !== null
                    && focused !== document.body
                    && column.contains(focused),
                filterPresent: filter !== null,
            });
            if (outcome === 'ignore') return;
            event.preventDefault();
            event.stopPropagation();
            filter?.focus();
        };
        document.addEventListener('keydown', onKeyDown, true);
        return () => document.removeEventListener('keydown', onKeyDown, true);
    }, [isOpen, mode, modeColumnVisible]);

    // ------------------------------------------------------------------
    // Close the active tab (Ctrl/Cmd+W)
    // ------------------------------------------------------------------
    //
    // Same capture-phase listener idiom as Quick Open above, and for the same
    // reason: it has to beat Monaco's own handlers inside a code buffer. The
    // routing rule — including the terminal carve-out and the "focused with an
    // empty strip still swallows it" case — lives in `closeTabRouting`, and the
    // close itself goes through `requestClose`, never `closeTab`, so a live PTY
    // or an unsaved buffer still gets its prompt.
    useEffect(() => {
        const onKeyDown = (event: KeyboardEvent) => {
            if (closeTabShortcut(event) === null) return;
            const root = panelRootRef.current;
            const focused = document.activeElement;
            const panelHasFocus = (
                root !== null
                && root.offsetParent !== null
                && focused !== null
                && focused !== document.body
                && root.contains(focused)
            );
            // "Inside the active terminal" is the tab's own mounted view, not the panel: focus parked on the strip's
            // tab button is not somebody typing at a prompt, so it must not fall through to the browser.
            const activeView = focused?.closest('[data-testid^="unified-panel-view-"]') ?? null;
            const focusedViewId = activeView?.getAttribute('data-testid')?.slice('unified-panel-view-'.length) ?? null;
            const outcome = closeTabOutcome({
                panelOpen: isOpen,
                panelHasFocus,
                focusInActiveTerminal: cocPageKindOf(active?.browserUrl) === 'terminal' && focusedViewId === activeId
                    && !!focused?.closest('[data-testid="browser-coc-page"]'),
                metaKey: event.metaKey,
                hasActiveTab: activeId !== null,
            });
            if (outcome === 'ignore') return;
            event.preventDefault();
            event.stopPropagation();
            if (outcome === 'close' && activeId !== null) requestClose(activeId);
        };
        document.addEventListener('keydown', onKeyDown, true);
        return () => document.removeEventListener('keydown', onKeyDown, true);
    }, [isOpen, active, activeId, requestClose]);

    // Alt+Left/Right belongs to the panel only when focus is inside a visible file view (a focused strip tab keeps
    // Alt+Arrow for reordering) and the requested history destination can actually be restored.
    useEffect(() => {
        const onKeyDown = (event: KeyboardEvent) => {
            const direction = keyboardNavigationDirection(event);
            if (direction === null) return;
            const root = panelRootRef.current;
            const focused = document.activeElement;
            if (tabStripClaimsKey(event, focused)) return;
            if (!panelOwnsFileNavigation({
                panelVisible: isOpen && root?.offsetParent !== null,
                interactionOwned: root !== null
                    && focused !== null
                    && focused !== document.body
                    && root.contains(focused),
                activeFile: active?.kind === 'file',
            })) return;
            // A file a diff's go to definition opened goes back to that diff first.
            const handled = (direction === 'back' && active !== null && returnToDiffDefinitionOrigin(workspaceId, active.id))
                || navigateFileHistory(direction);
            if (!handled) return;
            event.preventDefault();
            event.stopPropagation();
        };
        document.addEventListener('keydown', onKeyDown, true);
        return () => document.removeEventListener('keydown', onKeyDown, true);
    }, [active, isOpen, navigateFileHistory, workspaceId]);

    // Browser/Electron auxiliary buttons are 3 (Back) and 4 (Forward). A successful mousedown performs the step and
    // claims its matching mouseup; an invalid destination never suppresses either native event.
    useEffect(() => {
        const claimedButtons = new Set<number>();
        const onMouseDown = (event: MouseEvent) => {
            const direction = mouseNavigationDirection(event);
            if (direction === null) return;
            const root = panelRootRef.current;
            if (!panelOwnsFileNavigation({
                panelVisible: isOpen && root?.offsetParent !== null,
                interactionOwned: root !== null
                    && event.target instanceof Node
                    && root.contains(event.target),
                activeFile: active?.kind === 'file',
            })) return;
            if (!navigateFileHistory(direction)) return;
            claimedButtons.add(event.button);
            event.preventDefault();
            event.stopPropagation();
        };
        const onMouseUp = (event: MouseEvent) => {
            if (!claimedButtons.delete(event.button)) return;
            event.preventDefault();
            event.stopPropagation();
        };
        document.addEventListener('mousedown', onMouseDown, true);
        document.addEventListener('mouseup', onMouseUp, true);
        return () => {
            document.removeEventListener('mousedown', onMouseDown, true);
            document.removeEventListener('mouseup', onMouseUp, true);
        };
    }, [active?.kind, isOpen, navigateFileHistory]);

    // A collapsed panel has no dialog to show: dismiss rather than leave one
    // floating over the chat with nothing behind it.
    useEffect(() => {
        if (isOpen) return;
        setQuickOpenVisible(false);
        setExactOpenVisible(false);
    }, [isOpen]);

    const cancelClose = useCallback(() => {
        setPendingClose(null);
        setCloseError(null);
        setCloseBusy(false);
        scheduleBulkCloseContinuation();
    }, [scheduleBulkCloseContinuation]);

    // Terminate, then close — never the other way round. If the server refuses,
    // the tab and its sessions both stay and the dialog turns into a retry.
    const confirmClose = useCallback(() => {
        if (pendingClose === null || closeBusy) return;
        const { tabId, workspaceId: owner, sessionIds } = pendingClose;
        setCloseBusy(true);
        setCloseError(null);
        void terminateTerminalSessions(owner, sessionIds)
            .then(() => {
                setPendingClose(null);
                setCloseBusy(false);
                closeTabByUser(tabId);
                scheduleBulkCloseContinuation();
            })
            .catch(err => {
                console.error('Failed to terminate terminal session:', err);
                setCloseBusy(false);
                setCloseError(tr('repoDetail.couldNotTerminateTheTerminalSession'));
            });
    }, [pendingClose, closeBusy, closeTabByUser, scheduleBulkCloseContinuation]);

    // A pending prompt whose tab went away (a chat switch, a close from elsewhere) has nothing left to confirm.
    useEffect(() => {
        if (pendingClose === null) return;
        if (!tabs.some(tab => tab.id === pendingClose.tabId)) cancelClose();
    }, [tabs, pendingClose, cancelClose]);

    /**
     * Cancel: the tab, its buffer, and its unsaved edits are all left alone — and so is the preview slot, so a
     * cancelled replacement leaves the old file showing rather than opening the new one anyway.
     */
    const cancelDirtyClose = useCallback(() => {
        pendingPreviewOpen.current = null;
        setPendingDirty(null);
        setDirtyError(null);
        setDirtySaving(false);
        scheduleBulkCloseContinuation();
    }, [scheduleBulkCloseContinuation]);

    /** Don't Save: close the tab and let the buffer go with it. */
    const discardAndClose = useCallback(() => {
        const pending = pendingDirty;
        if (pending === null) return;
        setPendingDirty(null);
        setDirtyError(null);
        closeTabByUser(pending.tabId);
        scheduleBulkCloseContinuation();
    }, [pendingDirty, closeTabByUser, scheduleBulkCloseContinuation]);

    /**
     * Save: write the buffer, then close. A write that fails — or a tab that registered no save function at all —
     * keeps the tab open and dirty with the error on the prompt, so a failed save is never reported as a close.
     */
    const saveAndClose = useCallback(() => {
        const pending = pendingDirty;
        if (pending === null || dirtySaving) return;
        const save = saveHandlers.current.get(pending.tabId);
        setDirtySaving(true);
        setDirtyError(null);
        void Promise.resolve(save ? save() : false)
            .catch(() => false)
            .then(saved => {
                setDirtySaving(false);
                if (!saved) {
                    setDirtyError(DIRTY_CLOSE_SAVE_FAILED);
                    return;
                }
                setPendingDirty(null);
                closeTabByUser(pending.tabId);
                scheduleBulkCloseContinuation();
            });
    }, [pendingDirty, dirtySaving, closeTabByUser, scheduleBulkCloseContinuation]);

    // Same rule as the terminal prompt: a question about a tab that is no longer
    // there (a chat switch, a close from elsewhere) has nothing left to answer.
    useEffect(() => {
        if (pendingDirty === null) return;
        if (!tabs.some(tab => tab.id === pendingDirty.tabId)) cancelDirtyClose();
    }, [tabs, pendingDirty, cancelDirtyClose]);

    // The "+" menu. Dismissal always hands focus back to whatever opened it —
    // the "+" button or the empty state's "Open…".
    const { menuOpen, setMenuOpen, menuRef, menuTriggerRef, closeMenu } = useDismissableMenu();

    const openBrowserFromShortcut = useCallback((url?: string) => {
        setMenuOpen(false);
        open(browserOpenInput({ ...browserOwner, chatId }, url));
    }, [open, browserOwner, chatId]);

    const { tabHintsVisible } = useBrowserTabShortcuts({
        isOpen, active, panelRootRef, menuRef, workspaceId, routingRef, chatId,
        closedTabScopeKey, targetOptions, open, openBrowserFromShortcut, activateWithNavigation, setMenuOpen, setFocusTabId,
    });

    // A concrete resource picked in the menu (a searched file, a chat canvas). The menu decides the descriptor —
    // owning clone, chat scope, normalized identity — so the panel only has to file it.
    const openResource = useCallback((input: OpenUnifiedTabInput) => {
        setMenuOpen(false);
        if (input.kind === 'file' && !input.resourceId.startsWith(WORKSPACE_PREVIEW_PREFIX)) {
            openFileForOwner({ path: input.resourceId, name: input.label, line: input.line, column: input.column },
                { preview: false }, input.ownerWorkspaceId, input.ownerRoutingRef, input.repoLabel);
        } else open(input);
    }, [open, openFileForOwner]);

    // Terminal, Settings and Canvas are `coc://` pages in web tabs. The text never names an owner: Settings uses the
    // panel scope, Terminal and Canvas the web tab's own owner. A canvas page stays with the chat stored on the tab.
    const settingsAvailable = settingsOwner === (routingRef ?? workspaceId);
    const resolveCocPage = useCallback((address: CocAddress, tab: { id?: string; ownerWorkspaceId: string; ownerRoutingRef?: string | null; browserChatId?: string; repoLabel?: string }): CocPage | string => {
        if (address.kind === 'settings') {
            const ownTab = (tab.ownerRoutingRef ?? tab.ownerWorkspaceId) === (routingRef ?? workspaceId);
            return settingsAvailable && ownTab ? { kind: 'settings', ownerKey: routingRef ?? workspaceId } : tr('repoDetail.settingsIsNotAvailableForThis');
        }
        if (address.kind === 'terminal') {
            return { kind: 'terminal', ownerWorkspaceId: tab.ownerWorkspaceId, ownerRoutingRef: tab.ownerRoutingRef };
        }
        if (address.kind === 'canvas' || address.kind === 'artifact') {
            const pageChat = tab.browserChatId ?? chatId;
            if (!pageChat) return address.kind === 'canvas' ? tr('repoDetail.openAChatToViewA') : tr('repoDetail.openAChatToViewAn');
            return {
                kind: 'canvas', canvasId: address.kind === 'canvas' ? address.canvasId : address.artifactId, ownerWorkspaceId: tab.ownerWorkspaceId,
                ownerRoutingRef: tab.ownerRoutingRef, scopeWorkspaceId: workspaceId, chatId: pageChat,
                ...(tab.repoLabel ? { repoLabel: tab.repoLabel } : {}),
            };
        }
        if (address.kind === 'notes') {
            return {
                kind: 'notes', ownerWorkspaceId: tab.ownerWorkspaceId, ownerRoutingRef: tab.ownerRoutingRef ?? null,
                notePath: address.notePath ?? null,
            };
        }
        if (address.kind === 'ralph') {
            return { kind: 'ralph', ownerWorkspaceId: tab.ownerWorkspaceId, ownerRoutingRef: tab.ownerRoutingRef, sessionId: address.sessionId };
        }
        if (address.kind === 'automation') {
            const pageChat = tab.browserChatId ?? chatId;
            return pageChat ? { kind: 'automation', chatId: pageChat } : tr('repoDetail.openAChatToSeeIts');
        }
        return {
            kind: 'git', ownerWorkspaceId: tab.ownerWorkspaceId, ownerRoutingRef: tab.ownerRoutingRef,
            ...(address.gitMemberId === undefined ? {} : { gitMemberId: address.gitMemberId }),
            ...(address.view === undefined ? {} : { view: address.view }),
        };
    }, [settingsAvailable, routingRef, workspaceId, chatId]);
    // The "+" menu and outside links open a page in a web tab, or focus the visible tab already showing it. A To-do
    // item address always opens anew. Explicit Terminal opens are ephemeral requests; restored tabs never create
    // PTYs.
    const [cocOpenRequests, setCocOpenRequests] = useState<Record<string, number>>({});
    useEffect(() => {
        setCocOpenRequests(prev => {
            const retained = Object.fromEntries(Object.entries(prev).filter(([id]) => state.workspaceTabs.some(tab => tab.id === id)));
            return Object.keys(retained).length === Object.keys(prev).length ? prev : retained;
        });
    }, [state.workspaceTabs]);
    const openCocPage = useCallback((address: CocAddress): string | void => {
        if (address.kind === 'automation') {
            // Every chat already shows its one Automation tab; focus it.
            if (automationId === null) return tr('repoDetail.openAChatToSeeIts');
            setMenuOpen(false);
            activate(automationId);
            return;
        }
        if (address.kind === 'notes') {
            setMenuOpen(false);
            open(panelNotesInput({ workspaceId, routingRef: routingRef ?? null, chatId }, address.notePath));
            return;
        }
        if (address.kind === 'git') {
            // The workspace's one Git page, so its detail follows the address:
            // a plain web tab at this address would show no commit.
            setMenuOpen(false);
            openPanelWorkspaceResource('git', { workspaceId, routingRef: routingRef ?? null, chatId },
                { gitMemberId: address.gitMemberId, view: address.view });
            return;
        }
        if (address.kind === 'canvas' || address.kind === 'artifact') {
            if (chatId === null) return address.kind === 'canvas' ? tr('repoDetail.openAChatToViewA') : tr('repoDetail.openAChatToViewAn');
            setMenuOpen(false);
            const input = canvasPageInput(address.kind === 'canvas'
                ? { id: address.canvasId }
                : { id: address.artifactId, artifact: true }, {
                ownerWorkspaceId: workspaceId,
                ...(routingRef === undefined ? {} : { ownerRoutingRef: routingRef }),
                chatId,
                browserChatId: chatId,
            });
            const existing = tabs.find(tab => isSameCocPageTab(tab, input));
            if (existing) activate(existing.id);
            else open(input);
            return;
        }
        const owner = address.kind === 'settings' ? { ownerWorkspaceId: workspaceId, ownerRoutingRef: routingRef ?? null }
            : { ownerWorkspaceId: target, ownerRoutingRef: targetRoutingRef };
        const page = resolveCocPage(address, owner);
        if (typeof page === 'string') return page;
        setMenuOpen(false);
        const input = browserOpenInput({
            ...owner,
            chatId,
            browserChatId: null,
            ...(page.kind === 'terminal' && target !== workspaceId && targetLabel ? { repoLabel: targetLabel } : {}),
        }, formatCocAddress(address));
        const existing = tabs.find(tab => isSameCocPageTab(tab, input));
        if (existing) activate(existing.id);
        else open(input);
        if (page.kind !== 'terminal') return;
        const id = existing?.id ?? unifiedTabId(input);
        setCocOpenRequests(prev => ({ ...prev, [id]: (prev[id] ?? 0) + 1 }));
    }, [workspaceId, routingRef, target, targetRoutingRef, targetLabel, chatId, resolveCocPage, tabs, open, activate, automationId]);
    const automationView = useMemo<ChatAutomationView>(() => ({
        chatId,
        automation: chatAutomation,
    }), [chatId, chatAutomation]);

    // The strip's repo picker. A switch closes the "+" menu: its search results are scoped to the repo that was
    // current when they were fetched, so keeping it open would list files from the repo the user just left.
    const selectTarget = useCallback((next: string) => {
        const switched = dock.setTarget(next);
        if (switched) setMenuOpen(false);
        return switched;
    }, [dock.setTarget]);

    // The menu drops down under whichever button opened it. Read the button off the click itself: Safari does not
    // focus buttons on click, so document.activeElement is not reliably the trigger.
    const [menuAnchor, setMenuAnchor] = useState<HTMLElement | null>(null);
    const toggleMenu = useCallback((event?: ReactMouseEvent<HTMLElement>) => {
        const trigger = event?.currentTarget ?? null;
        menuTriggerRef.current = trigger ?? document.activeElement as HTMLElement | null;
        setMenuAnchor(trigger);
        setMenuOpen(prev => !prev);
    }, []);

    const gitContentRef = useRef<HTMLDivElement | null>(null);
    const { width: gitContentWidth } = useContainerWidth(gitContentRef, { throttleMs: 0 });
    const availableGitWidth = Math.max(0, (gitContentWidth || width) - (modeColumnVisible && !navigatorCoversPanel ? treeWidth + 6 : 0));
    const gitNavigatorNarrow = !!gitNavigator && gitActive && (isMobile || availableGitWidth < 240 + 420);
    const gitShowDetail = gitNavigatorNarrow && gitDetailOpen;

    return (
        <ChatAutomationContext.Provider value={automationView}>
        <div
            ref={panelRootRef}
            className={cn(
                'unified-right-panel flex h-full border-l border-[#e5e5e5] dark:border-[#333]',
                expanded ? 'min-w-0 flex-1' : 'flex-shrink-0',
            )}
            // Collapsed hides the column without unmounting it: tabs, drafts,
            // and terminal sessions all survive a collapse/reopen cycle.
            style={{ display: isOpen ? undefined : 'none' }}
            data-testid="unified-right-panel"
            data-open={isOpen ? 'true' : 'false'}
            data-expanded={expanded ? 'true' : 'false'}
        >
            {/* Left-edge resize handle — drag left to widen the right-anchored panel.
                Hidden while expanded: there is nothing left of the panel to resize against. */}
            {!expanded && <div
                className={cn(
                    'group relative flex w-2 flex-shrink-0 cursor-col-resize items-center justify-center border-x border-[#e0e0e0] dark:border-[#333]',
                    'hover:bg-[#5b4bdb]/15 active:bg-[#5b4bdb]/25 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#5b4bdb]/40 transition-colors',
                    isDragging && 'bg-[#5b4bdb]/20',
                )}
                onMouseDown={handleMouseDown}
                onTouchStart={handleTouchStart}
                data-testid="unified-panel-resize-handle"
                role="separator"
                aria-orientation="vertical"
                aria-label={tr('repoDetail.resizeRightPanel')}
                aria-valuemin={DOCK_MIN_WIDTH}
                aria-valuemax={maxWidth}
                aria-valuenow={width}
                tabIndex={0}
            >
                <span className="h-full w-px bg-[#c8c8c8] dark:bg-[#5a5a5a] group-hover:w-[2px] group-hover:bg-[#5b4bdb] transition-all" />
            </div>}

            <div
                className={cn('relative flex min-h-0 flex-col overflow-hidden', expanded && 'min-w-0 flex-1')}
                style={expanded ? undefined : { width }}
                data-testid="unified-panel-body"
            >
                {fileIdentity.error}
                <UnifiedPanelTabStrip
                    hideBrowserRepoLabels={isRepoGroupWorkspaceId(workspaceId)}
                    tabs={tabs}
                    activeId={hostActive === null && !navigatorCoversPanel ? activeId : null}
                    dirtyIds={dirtyIds}
                    errorIds={errorIds}
                    onActivate={hostOwnsVisibility ? (id => { setHostActiveId(null); activateWithNavigation(id); }) : activateWithNavigation}
                    hostTabs={hostTabs}
                    activeHostId={hostActive}
                    onActivateHost={id => { setNavigatorRequested(false); setHostActiveId(id); }}
                    onClose={requestClose}
                    onCloseMany={requestBulkClose}
                    onMove={move}
                    browserShortcuts={{ mac: browserTabShortcutsMac(), hintsVisible: tabHintsVisible }}
                    reorderScope={JSON.stringify([workspaceId, routingRef, chatId])}
                    fixedId={automationId}
                    onPromote={promote}
                    fileActionAvailability={tab => ({
                        ...unifiedPanelFileActionAvailability(tab, rootPathForTab(tab)),
                        openToSide: true,
                    })}
                    gitOpenSource={gitOpenSourceFor}
                    gitSwitchSource={gitSwitchSourceFor}
                    onMenuAction={handleTabMenuAction}
                    onTabDragChange={handleTabDragChange}
                    contextDragPayload={tab => tab.kind === 'file'
                        ? createWorkingTreeFileContextPayload(tab) : null}
                    onOpenMenu={toggleMenu}
                    leadingControls={(
                        <UnifiedPanelRepoPicker
                            target={target}
                            targets={targetOptions}
                            onSelectTarget={selectTarget}
                        />
                    )}
                    trailing={onHide ? (
                        <>
                            {toolbar === null && hostActive === null ? navigatorControls('strip') : null}
                            <button type="button" onClick={onHide} aria-label={tr('repoDetail.hidePanel')} title={tr('repoDetail.hidePanel')} data-testid="unified-panel-hide"
                                className="flex w-8 flex-shrink-0 cursor-pointer items-center justify-center border-none bg-transparent text-sm text-[#616161] hover:text-[#1f1f1f] dark:text-[#9d9d9d] dark:hover:text-white">
                                ×
                            </button>
                        </>
                    ) : toolbar === null ? navigatorControls('strip') : undefined}
                />

                {menuOpen && (
                    <div ref={menuRef} className="contents">
                        <UnifiedPanelOpenMenu
                            anchor={menuAnchor}
                            settingsAvailable={settingsAvailable}
                            onOpenCocAddress={address => {
                                const result = openCocPage(address);
                                if (!result) { setNavigatorRequested(false); setHostActiveId(null); }
                                return result;
                            }}
                            gitAvailable={gitMenuTarget !== null || groupRootGitAvailable}
                            workspaceId={workspaceId}
                            chatId={chatId}
                            target={target}
                            targetRoutingRef={targetRoutingRef}
                            targets={targetOptions}
                            browserOwner={browserOwner}
                            onOpenResource={input => { setNavigatorRequested(false); setHostActiveId(null); openResource(input); }}
                            onOpenWorkspaceResource={kind => {
                                setMenuOpen(false);
                                // Explorer is a panel mode, not a resource tab.
                                if (kind === 'explorer') {
                                    showExplorer();
                                    return;
                                }
                                setNavigatorRequested(false);
                                setHostActiveId(null);
                                if (kind === 'git') {
                                    if (appDispatch && gitMenuTarget) {
                                        openPanelGitBranchChanges(appDispatch, gitMenuTarget);
                                    } else if (groupRootGitAvailable) {
                                        const input = panelGitInput({ workspaceId, routingRef: routingRef ?? null, chatId });
                                        const existing = tabs.find(tab => isSameCocPageTab(tab, input));
                                        if (existing) activate(existing.id);
                                        else open(input);
                                    }
                                    return;
                                }
                                openWorkspaceResource(kind);
                            }}
                            onClose={closeMenu}
                        />
                    </div>
                )}

                {/* Resource views on the left, the selected navigator mode on
                    the right — one row spanning everything below the strip. */}
                {/* Mounted on first visit, then hidden rather than unmounted, so an
                    open thread, its scroll and its draft survive a tab switch. */}
                {hostTabs?.map(tab => (tab.id === hostActive || visitedHostTabs.has(tab.id)) && (
                    <div key={tab.id} className="flex min-h-0 min-w-0 flex-1 flex-col" data-testid={`unified-panel-host-content-${tab.id}`}
                        style={tab.id === hostActive ? undefined : { display: 'none' }}>
                        {tab.content}
                    </div>
                ))}
                {/* Hidden, not unmounted, behind a host tab: terminals and drafts survive. */}
                <div ref={gitContentRef} className="flex min-h-0 min-w-0 flex-1" data-testid="unified-panel-content"
                    style={hostActive === null ? undefined : { display: 'none' }}>
                    {gitNavigator && (
                        // Mounted once a Git tab exists (so its detail keeps portaling),
                        // shown only while that tab is selected.
                        tabs.some(tab => cocPageKindOf(tab.browserUrl) === 'git') && (
                            <div className={cn('flex flex-shrink-0 flex-col overflow-hidden border-[#e5e5e5] dark:border-[#333]',
                                gitNavigatorNarrow ? 'min-w-0 flex-1' : 'w-[240px] min-w-[200px] border-r')}
                                data-testid="unified-panel-git-navigator"
                                style={!navigatorCoversPanel && gitActive && !gitShowDetail ? undefined : { display: 'none' }}>
                                <GitNavigatorOpenDetailContext.Provider value={openGitDetail}>{gitNavigator}</GitNavigatorOpenDetailContext.Provider>
                            </div>
                        )
                    )}
                    <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden"
                        style={navigatorCoversPanel || (gitNavigatorNarrow && !gitShowDetail) ? { display: 'none' } : undefined}>
                    {gitShowDetail && (
                        <div className="flex h-11 flex-shrink-0 items-center border-b border-[#e0e0e0] bg-[#f3f3f3] px-2 dark:border-[#3c3c3c] dark:bg-[#252526]">
                            <button type="button" className="touch-target flex items-center gap-1 rounded px-2 text-sm text-[#5b4bdb] dark:text-[#8577f5]"
                                onClick={() => setGitDetailOpen(false)} data-testid="unified-panel-git-back">
                                {tr('repoDetail.backToChanges')}
                            </button>
                        </div>
                    )}
                    {toolbar !== null && (
                        <UnifiedPanelToolbar
                            breadcrumbs={toolbar}
                            workspaceId={active?.ownerWorkspaceId ?? target}
                            routingRef={active?.ownerRoutingRef}
                            onOpenFile={openBreadcrumbFile}
                            reload={active ? reloadControls[active.id] : undefined}
                            history={historyAvailable && active ? {
                                open: historyTab !== null,
                                onToggle: () => setHistoryTabId(historyTab ? null : active.id),
                            } : undefined}
                            blame={blameAvailable && active ? {
                                shown: blameShownIds.has(active.id),
                                onToggle: () => toggleBlame(active.id),
                            } : undefined}
                            trailing={navigatorControls('toolbar')}
                        />
                    )}
                    {splitShown && split !== null && (
                        <div
                            className="flex h-[24px] flex-shrink-0 border-b border-[#e5e5e5] bg-[#f8f8f8] text-[11px] dark:border-[#333] dark:bg-[#252526]"
                            data-testid="unified-panel-split-header"
                        >
                            {(['left', 'right'] as const).map(pane => {
                                const paneTab = tabs.find(tab => tab.id === split[pane]);
                                const focused = split.focus === pane;
                                return (
                                    <div
                                        key={pane}
                                        className={cn(
                                            'flex min-w-0 items-center gap-1 border-t-2 px-2',
                                            focused ? 'border-[#5b4bdb] dark:border-[#8577f5]' : 'border-transparent',
                                        )}
                                        style={pane === 'left'
                                            ? { flex: `0 0 ${splitLeftBasis}`, marginRight: SOURCE_SPLIT_DIVIDER_WIDTH }
                                            : { flex: '1 1 0' }}
                                        data-testid={`unified-panel-split-pane-header-${pane}`}
                                        data-focused={focused ? 'true' : 'false'}
                                    >
                                        <button
                                            type="button"
                                            className="min-w-0 flex-1 truncate border-none bg-transparent p-0 text-left text-[#3b3b3b] dark:text-[#cccccc]"
                                            aria-pressed={focused}
                                            title={paneTab ? dirtyCloseLabel(paneTab) : undefined}
                                            onClick={() => focusSourcePane(pane)}
                                            data-testid={`unified-panel-split-pane-label-${pane}`}
                                        >
                                            {paneTab?.label}
                                            {paneTab?.repoLabel ? <span className="sr-only"> — {paneTab.repoLabel}</span> : null}
                                            {paneTab && dirtyIds.has(paneTab.id) ? <span aria-label={tr('repoDetail.unsavedChanges')}> ●</span> : null}
                                        </button>
                                        <button
                                            type="button"
                                            aria-label={tr('repoDetail.closePanePane', { pane })}
                                            title={tr('repoDetail.closePanePane', { pane })}
                                            className="flex h-4 w-4 flex-shrink-0 items-center justify-center rounded border-none bg-transparent p-0 text-[#616161] hover:bg-black/10 dark:text-[#9d9d9d] dark:hover:bg-white/10"
                                            onClick={() => closeSourcePane(pane)}
                                            data-testid={`unified-panel-split-close-${pane}`}
                                        >
                                            ×
                                        </button>
                                    </div>
                                );
                            })}
                        </div>
                    )}
                    <div
                        ref={viewsRef}
                        className="relative flex min-h-0 min-w-0 flex-1 overflow-hidden"
                        data-testid="unified-panel-views"
                        data-split={splitShown ? 'true' : split !== null ? 'collapsed' : undefined}
                    >
                    {tabs.length === 0 ? (
                        <div
                            className="flex min-h-0 flex-1 flex-col items-center justify-center gap-2 p-4 text-center"
                            data-testid="unified-panel-empty"
                        >
                            <p className="text-xs text-[#616161] dark:text-[#9d9d9d]">{tr('repoDetail.nothingOpenInThisPanel')}</p>
                            <button
                                type="button"
                                data-testid="unified-panel-empty-open"
                                onClick={toggleMenu}
                                className={cn(
                                    'tap-target rounded border border-[#c8c8c8] px-2.5 py-1 text-xs text-[#1f1f1f] hover:bg-[#e8e8e8]',
                                    'focus:outline-none focus-visible:ring-2 focus-visible:ring-[#5b4bdb]/40',
                                    'dark:border-[#3c3c3c] dark:text-[#cccccc] dark:hover:bg-[#37373d]',
                                )}
                            >
                                {tr('repoDetail.open')}
                            </button>
                        </div>
                    ) : null}
                    {mountedTabs.map(tab => {
                            const pane = splitPaneOf(tab.id);
                            const visible = (splitShown ? pane !== null : tab.id === activeId) && tab.id !== historyTab?.id;
                            return (
                            <div
                                key={tab.id}
                                className={cn(
                                    'flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden',
                                    pane !== null && pane === split?.focus && 'ring-1 ring-inset ring-[#5b4bdb]/50 dark:ring-[#8577f5]/50',
                                )}
                                style={{
                                    display: visible ? undefined : 'none',
                                    ...(pane === 'left' ? { order: 0, flex: `0 0 ${splitLeftBasis}` } : {}),
                                    ...(pane === 'right' ? { order: 2 } : {}),
                                }}
                                // Native pointer focus on rendered file content stays in this
                                // panel; nested editors and controls keep their own focus.
                                tabIndex={tab.kind === 'file' ? -1 : undefined}
                                data-testid={`unified-panel-view-${tab.id}`}
                                data-active={tab.id === activeId ? 'true' : 'false'}
                                data-split-pane={pane ?? undefined}
                                onMouseDownCapture={pane === null ? undefined : () => focusSourcePane(pane)}
                                onFocusCapture={pane === null ? undefined : () => focusSourcePane(pane)}
                            >
                                {tab.kind === 'html-page' && tab.htmlPageId ? (
                                    <UnifiedHtmlPageTab
                                        tabId={tab.id}
                                        pageId={tab.htmlPageId}
                                        filePath={tab.resourceId}
                                        chatId={chatId}
                                        wsId={tab.ownerWorkspaceId}
                                        active={tab.id === activeId}
                                        visible={isOpen}
                                        nativeCovered={menuOpen || quickOpenVisible || exactOpenVisible || pendingClose !== null || pendingDirty !== null}
                                        onErrorChange={handleErrorChange}
                                    />
                                ) : tab.kind === 'browser' ? (
                                    <BrowserTab
                                        panelScope={workspaceId}
                                        workspaceId={tab.ownerWorkspaceId}
                                        routingRef={tab.ownerRoutingRef ?? null}
                                        tabId={tab.id}
                                        viewId={tab.resourceId}
                                        sessionKey={browserSessionKey(tab)}
                                        chatId={tab.browserChatId ?? (tab.ownerWorkspaceId === demoWorkspaceId && browserSessionKey(tab) === demoRoutingRef ? demoProcessId ?? null : null)}
                                        selectedChatId={demoProcessId ?? null}
                                        url={tab.browserUrl}
                                        relatedEngine={tab.browserEngine}
                                        active={tab.id === activeId}
                                        visible={isOpen}
                                        nativeCovered={menuOpen || quickOpenVisible || exactOpenVisible || pendingClose !== null || pendingDirty !== null}
                                        onOpenHistoryUrl={openBrowserFromShortcut}
                                        resolveCocPage={address => resolveCocPage(address, tab)}
                                        onTerminalSessionsChange={handleTerminalSessions}
                                        cocOpenRequest={cocOpenRequests[tab.id]}
                                        historyOwnerKey={JSON.stringify([target, targetRoutingRef])}
                                        onNavigate={navigateBrowser}
                                        onPageState={followBrowserPage}
                                        onClose={() => requestClose(tab.id)}
                                        onDirtyChange={isDirty => handleDirtyChange(tab.id, isDirty)}
                                        onRegisterSave={save => handleRegisterSave(tab.id, save)}
                                        onCanvasTitle={title => updateBrowser(tab.id, { label: title })}
                                        gitMembers={tab.ownerWorkspaceId === workspaceId ? repoGroup?.members : undefined}
                                    />
                                ) : <UnifiedTabView
                                    tab={tab}
                                    scopeWorkspaceId={workspaceId}
                                    definitionPreviewOwners={definitionPreviewOwners}
                                    onClose={requestClose}
                                    onDirtyChange={handleDirtyChange}
                                    onErrorChange={handleErrorChange}
                                    onRegisterSave={handleRegisterSave}
                                    onOpenFile={openNavigationFile}
                                    onOpenExternal={openNavigationExternal}
                                    onFileNavigationMount={handleFileNavigationMount}
                                    onFileNavigationLocation={handleFileNavigationLocation}
                                    onSourceModelChange={handleSourceModelChange}
                                    onReloadControlChange={handleReloadControl}
                                    blameShown={blameShownIds.has(tab.id)}
                                    onBlameSupportChange={handleBlameSupport}
                                    onOpenBlameCommit={openBlameCommit}
                                />}
                            </div>
                            );
                        })}
                    {historyTab && (
                        <UnifiedFileHistory
                            key={historyTab.id}
                            workspaceId={historyTab.ownerWorkspaceId}
                            routingRef={historyTab.ownerRoutingRef}
                            filePath={historyTab.resourceId}
                            onClose={() => setHistoryTabId(null)}
                        />
                    )}

                    {splitShown && split !== null && (
                        <div
                            role="separator"
                            aria-orientation="vertical"
                            aria-label={tr('repoDetail.resizeSourcePanes')}
                            aria-valuemin={0}
                            aria-valuemax={100}
                            aria-valuenow={Math.round(splitRatio * 100)}
                            tabIndex={0}
                            className="flex-shrink-0 cursor-col-resize bg-[#e5e5e5] hover:bg-[#5b4bdb]/40 focus-visible:bg-[#5b4bdb]/60 focus-visible:outline-none dark:bg-[#333]"
                            style={{ order: 1, width: SOURCE_SPLIT_DIVIDER_WIDTH }}
                            data-testid="unified-panel-split-divider"
                            onMouseDown={startSourceSplitResize}
                            onKeyDown={event => {
                                const next = event.key === 'ArrowLeft' ? splitRatio - SOURCE_SPLIT_RATIO_STEP
                                    : event.key === 'ArrowRight' ? splitRatio + SOURCE_SPLIT_RATIO_STEP
                                        : event.key === 'Home' ? 0
                                            : event.key === 'End' ? 1 : null;
                                if (next === null) return;
                                event.preventDefault();
                                setSourceSplitRatio(next);
                            }}
                        />
                    )}
                    {/* One file in both panes: the right pane is a second editor
                        on the left pane's model, never a second buffer. */}
                    {splitShown && split !== null && split.left === split.right && (
                        <div
                            className={cn(
                                'flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden',
                                split.focus === 'right' && 'ring-1 ring-inset ring-[#5b4bdb]/50 dark:ring-[#8577f5]/50',
                            )}
                            style={{ order: 2 }}
                            data-split-pane="right"
                            onMouseDownCapture={() => focusSourcePane('right')}
                            onFocusCapture={() => focusSourcePane('right')}
                        >
                            <UnifiedSourceMirror
                                shared={sourceModels.get(split.left) ?? null}
                                onSave={() => saveHandlers.current.get(split.left)?.()}
                            />
                        </div>
                    )}

                    {/* A tab is selected but its view has not mounted yet (restored while the panel was collapsed):
                        show nothing rather than the empty state, which would read as "no tabs". */}
                    {tabs.length > 0 && active !== null && !mountedIds.has(active.id) && (
                        <div className="min-h-0 flex-1" data-testid="unified-panel-pending" />
                    )}

                    {/* A source-file tab dragged from the strip can land on the
                        right half; other kinds never get a target. */}
                    {splitDropAvailable && (
                        <div
                            className={cn(
                                'absolute inset-y-0 right-0 z-20 flex w-1/2 items-center justify-center border-2 border-dashed text-xs',
                                splitDropHover
                                    ? 'border-[#5b4bdb] bg-[#5b4bdb]/15 text-[#5b4bdb] dark:border-[#8577f5] dark:text-[#8577f5]'
                                    : 'border-transparent bg-[#5b4bdb]/5 text-transparent',
                            )}
                            data-testid="unified-panel-split-drop-target"
                            data-hover={splitDropHover ? 'true' : 'false'}
                            onDragEnter={event => {
                                event.preventDefault();
                                setSplitDropHover(true);
                            }}
                            onDragOver={event => {
                                event.preventDefault();
                                if (event.dataTransfer) event.dataTransfer.dropEffect = 'move';
                                setSplitDropHover(true);
                            }}
                            onDragLeave={() => setSplitDropHover(false)}
                            onDrop={event => {
                                event.preventDefault();
                                const tabId = draggedTabId;
                                setDraggedTabId(null);
                                setSplitDropHover(false);
                                if (tabId !== null) openToSide(tabId);
                            }}
                        >
                            {tr('repoDetail.openToTheRight')}
                        </div>
                    )}
                    </div>
                    </div>

                    {/* Search and Explorer share this one navigator slot and its persisted width. A mode mounts on
                        first use and then stays mounted so switching never loses Search or tree state. */}
                    {mountedModes.size > 0 && (
                        <div
                            className={cn('flex min-h-0', navigatorCoversPanel ? 'min-w-0 flex-1' : 'flex-shrink-0')}
                            style={{ display: modeColumnVisible ? undefined : 'none' }}
                            data-testid={navigatorOpen ? 'unified-panel-tree' : 'unified-panel-mode-column'}
                            data-mode={mode}
                        >
                            {/* Right-anchored column: drag left to widen it. */}
                            <div
                                className={cn(
                                    'group relative flex w-1.5 flex-shrink-0 cursor-col-resize items-center justify-center border-l border-[#e0e0e0] dark:border-[#333]',
                                    'hover:bg-[#5b4bdb]/15 active:bg-[#5b4bdb]/25 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#5b4bdb]/40 transition-colors',
                                    treeResize.isDragging && 'bg-[#5b4bdb]/20',
                                )}
                                style={navigatorCoversPanel ? { display: 'none' } : undefined}
                                onMouseDown={treeResize.handleMouseDown}
                                onTouchStart={treeResize.handleTouchStart}
                                data-testid="unified-panel-tree-resize-handle"
                                role="separator"
                                aria-orientation="vertical"
                                aria-label={tr('repoDetail.resizeFileTree')}
                                aria-valuemin={UNIFIED_TREE_MIN_WIDTH}
                                aria-valuemax={maxUnifiedTreeWidth(width)}
                                aria-valuenow={treeWidth}
                                tabIndex={0}
                            />
                            <div
                                className={cn('flex min-h-0 flex-col overflow-hidden', navigatorCoversPanel ? 'min-w-0 flex-1' : 'flex-shrink-0')}
                                style={navigatorCoversPanel ? undefined : { width: treeWidth }}
                                data-tree-width={treeWidth}
                            >
                                {filesPlaceholder ? (
                                    <div className="flex min-h-0 flex-1 items-start p-3 text-[12.5px] text-[#616161] dark:text-[#a0a0a0]" data-testid="unified-panel-no-files">
                                        {filesPlaceholder}
                                    </div>
                                ) : <>
                                {mountedModes.has('explorer') && (
                                    <div
                                        className="flex min-h-0 flex-1 flex-col"
                                        style={{ display: mode === 'explorer' ? undefined : 'none' }}
                                        data-testid="unified-panel-explorer-mode"
                                    >
                                        <ExplorerPanel
                                            key={targetRoutingRef ?? target}
                                            workspaceId={target}
                                            routingRef={targetRoutingRef}
                                            // Same rule as an Explorer tab: only a column pointed at the panel's own
                                            // workspace may write the explorer deep-link hash, or a group member's
                                            // file click would navigate out of the group.
                                            deepLink={explorerDeepLink && target === workspaceId}
                                            onRouteWrite={recordExplorerRoute}
                                            mode="sidebar"
                                            activeFilePath={trackedTreeFile}
                                            revealRequest={
                                                treeRevealRequest?.ownerWorkspaceId === target
                                                    ? treeRevealRequest
                                                    : undefined
                                            }
                                            onOpenFile={openTreeFile}
                                        />
                                    </div>
                                )}
                                {mountedModes.has('search') && (
                                    <div
                                        className="flex min-h-0 flex-1 flex-col"
                                        style={{ display: mode === 'search' ? undefined : 'none' }}
                                        data-testid="unified-panel-search-mode"
                                    >
                                        <ContentSearchPanel
                                            key={targetRoutingRef ?? target}
                                            workspaceId={target}
                                            routingRef={targetRoutingRef}
                                            stateKey={targetRoutingRef ?? target}
                                            onOpenMatch={openSearchMatch}
                                            narrow={!navigatorCoversPanel && treeWidth < 300}
                                        />
                                    </div>
                                )}
                                </>}
                            </div>
                        </div>
                    )}
                </div>

                <QuickOpen
                    scope={repoGroup
                        ? {
                            kind: 'repo-group',
                            groupId: repoGroup.id,
                            groupName: repoGroup.name,
                            liveRepoCount: repoGroup.liveRepoCount,
                            baseUrl: repoGroup.baseUrl,
                        }
                        : { kind: 'repo', workspaceId: target, routingRef: targetRoutingRef }}
                    open={quickOpenVisible}
                    mode={paletteMode}
                    onClose={() => setQuickOpenVisible(false)}
                    onFileSelect={handleQuickOpenSelect}
                    onSymbolSelect={result => handleQuickOpenSelect(
                        {
                            path: result.path,
                            ...(result.workspaceId
                                ? { workspaceId: result.workspaceId, repoName: result.repoName ?? '' }
                                : {}),
                        } as QuickOpenResult,
                        { line: result.line, column: result.col },
                    )}
                />
                <ExactOpen
                    workspaceId={target}
                    routingRef={targetRoutingRef}
                    open={exactOpenVisible}
                    onClose={() => setExactOpenVisible(false)}
                    onFileSelect={handlePanelFileSelect}
                />

                <ToastContainer toasts={toasts} removeToast={removeToast} />

                <ExplorerCloseTabsDialog
                    open={pendingDirty !== null}
                    paths={pendingDirty === null ? [] : [pendingDirty.label]}
                    saving={dirtySaving}
                    error={dirtyError}
                    onSave={saveAndClose}
                    onDontSave={discardAndClose}
                    onCancel={cancelDirtyClose}
                />

                {pendingClose !== null && (
                    <UnifiedPanelCloseConfirm
                        message={terminalCloseConfirmMessage(pendingClose.sessionIds.length)}
                        confirmLabel={tr('repoDetail.terminate')}
                        error={closeError}
                        busy={closeBusy}
                        onCancel={cancelClose}
                        onConfirm={confirmClose}
                    />
                )}
            </div>
        </div>
        </ChatAutomationContext.Provider>
    );
}
