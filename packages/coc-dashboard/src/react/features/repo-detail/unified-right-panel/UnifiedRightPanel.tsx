import { useFileIdentityOpen } from '../../language-servers/useFileIdentityOpen';
import type { Repo } from '@plusplusoneplusplus/coc-api';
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
import { useCallback, useEffect, useMemo, useRef, useState, type MouseEvent as ReactMouseEvent, type ReactNode } from 'react';
import type { AppAction } from '../../../contexts/AppContext';
import { chatCommitPanelTarget, openPanelGitBranchChanges, openPanelGitCommit } from './panelGitCommit';
import { cn } from '../../../ui/cn';
import { useTabBlameState, useTabDirtyAndErrorState, useTabReloadControls } from './usePanelTabStatus';
import { useDismissableMenu } from './useDismissableMenu';
import { useFileNavigationHistory } from './useFileNavigationHistory';
import { usePanelBrowserPages } from './usePanelBrowserPages';
import { usePanelCocPages } from './usePanelCocPages';
import { usePanelFileOpening } from './usePanelFileOpening';
import { usePanelHostTabs } from './usePanelHostTabs';
import { usePanelKeyboard } from './usePanelKeyboard';
import { usePanelNavigator } from './usePanelNavigator';
import { usePanelOwners } from './usePanelOwners';
import { usePanelQuickOpen } from './usePanelQuickOpen';
import { usePanelTabMenuActions } from './usePanelTabMenuActions';
import { usePanelTreeReveal } from './usePanelTreeReveal';
import { usePanelSourceSplit } from './usePanelSourceSplit';
import { usePanelSourceSplitActions } from './usePanelSourceSplitActions';
import { usePanelTabClosing } from './usePanelTabClosing';
import { useBrowserTabShortcuts } from './useBrowserTabShortcuts';
import {
    browserTabShortcutsMac
} from './browserTabShortcuts';
import { useContainerWidth } from '../../chat/hooks/useContainerWidth';
import { DOCK_MIN_WIDTH, SearchIcon, setWorkspaceDockExpanded, setWorkspaceDockOpen, useWorkspaceDockExpanded, type DockTarget } from '../WorkspaceDockToggle';
import type { WorkspaceDockController } from '../useWorkspaceDock';
import { ExplorerCloseTabsDialog } from '../explorer/ExplorerCloseTabsDialog';
import { ContentSearchPanel } from '../explorer/ContentSearchPanel';
import { ExplorerPanel } from '../explorer/ExplorerPanel';
import { QuickOpen, type QuickOpenResult } from '../explorer/QuickOpen';
import { ExactOpen } from '../explorer/ExactOpen';
import { WORKSPACE_PREVIEW_PREFIX } from '../../../shared/file-viewer/workspacePreview';
import { UNIFIED_TREE_MIN_WIDTH, maxUnifiedTreeWidth } from './unifiedPanelTree';
import { UnifiedPanelCloseConfirm } from './UnifiedPanelCloseConfirm';
import { UnifiedPanelOpenMenu } from './UnifiedPanelOpenMenu';
import { UnifiedPanelRepoPicker } from './UnifiedPanelRepoPicker';
import { isRepoGroupWorkspaceId } from '../../../repos/virtualWorkspaceIds';
import { UnifiedPanelTabStrip } from './UnifiedPanelTabStrip';
import { UnifiedPanelToolbar } from './UnifiedPanelToolbar';
import { cocPageKindOf } from './unifiedPanelAddresses';
import { GitNavigatorOpenDetailContext } from './gitNavigatorContext';
import { UnifiedFileHistory } from './UnifiedFileHistory';
import { UnifiedPanelTreeToggle } from './UnifiedPanelTreeToggle';
import { unifiedToolbarBreadcrumbs } from './unifiedPanelBreadcrumbs';
import { UnifiedTabView } from './UnifiedTabView';
import { useWorkspaceSettingsOwner } from '../../repo-settings/WorkspaceSettingsHost';
import { panelGitInput } from './unifiedPanelWorkspaceResources';
import { UnifiedHtmlPageTab } from './UnifiedHtmlPageTab';
import { BrowserTab } from './ServerBrowserTab';
import { browserOpenInput, browserSessionKey, isSameCocPageTab } from './unifiedBrowserTabs';
import { type BrowserDemoOwner } from '../../../shared/file-path/browser-bridge';
import { setBrowserDemoViewingChat } from '../../../shared/file-path/browser-demo';
import { useUnifiedPanelTabs } from './useUnifiedPanelTabs';
import { SOURCE_SPLIT_DIVIDER_WIDTH, SOURCE_SPLIT_RATIO_STEP } from './unifiedPanelSourceSplit';
import { UnifiedSourceMirror } from './UnifiedSourceMirror';
import { terminalCloseConfirmMessage } from './unifiedTerminalClose';
import { dirtyCloseLabel } from './unifiedDirtyClose';
import { type OpenUnifiedTabInput, type UnifiedPanelTab } from './unifiedPanelTabsModel';
import { routingRefForPanelOwner } from './unifiedPanelOwnerRouting';
import { useChatAutomationChat } from './chatAutomationChats';
import { chatAutomationTabLabel, type ChatAutomationOwner } from './chatAutomationModel';
import { ChatAutomationContext, useChatAutomation, type ChatAutomationView } from './useChatAutomation';
import { createWorkingTreeFileContextPayload } from '../../chat/gitFileContext';
import { ToastContainer, useToast } from '../../../ui/Toast';
import { unifiedPanelFileActionAvailability } from './unifiedPanelTabMenuModel';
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
    const panelRootRef = useRef<HTMLDivElement | null>(null);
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
    const {
        hostActive, setHostActiveId, visitedHostTabs, navigatorRequested, setNavigatorRequested,
        gitActive, gitExplorerOpen, setGitExplorerOpen, gitDetailOpen, setGitDetailOpen, openGitDetail,
    } = usePanelHostTabs({
        workspaceId, chatId, hostTabs, hostActiveRequest, hostOwnsVisibility, state, active, activeId, automationId,
    });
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

    const {
        splitKeyRef, split, splitRef, splitShown, splitRatio, splitPaneOf, splitLeftBasis, viewsRef,
        sourceModels, handleSourceModelChange,
        draggedTabId, setDraggedTabId, splitDropHover, setSplitDropHover, splitDropAvailable, handleTabDragChange,
    } = usePanelSourceSplit({ workspaceId, chatId, tabs, active, isOpen, promote, setMountedIds });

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

    const {
        targetOptions, targetLabel, targetRoutingRef, browserOwner, definitionPreviewOwners, rootPathForTab,
        gitOpenSourceFor, gitSwitchSourceFor, gitMenuTarget, groupRootGitAvailable, openWorkspaceResource,
    } = usePanelOwners({
        workspaceId, routingRef, chatId, viewingChatOwner, workspaceRootPath, targets, repoGroup, appDispatch, dock, tabs, open, activate,
    });

    const {
        tree, navigatorOpen, navigatorCoversPanel, modeColumnVisible, mountedModes, treeResize, treeWidth, showExplorer, toggleNavigator,
    } = usePanelNavigator({
        workspaceId, hostTabs, dock, active, activeId, hostActive, setHostActiveId, navigatorRequested, setNavigatorRequested,
        gitActive, gitExplorerOpen, setGitExplorerOpen, hostOwnsVisibility, width, fillsScreen,
    });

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
                            'text-ink-soft hover:text-[#1f1f1f] focus-visible:outline-none focus-visible:ring-1',
                            'focus-visible:ring-inset focus-visible:ring-accent dark:text-ink-dark-muted dark:hover:text-white',
                            'dark:focus-visible:ring-accent-dark',
                            placement === 'strip'
                                ? 'h-[35px] w-8 border-l border-[#e5e5e5] dark:border-[#333]'
                                : 'tap-target h-5 w-5',
                            active && 'text-accent dark:text-accent-dark',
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

    const { openToSide, focusSourcePane, closeSourcePane, setSourceSplitRatio, startSourceSplitResize } = usePanelSourceSplitActions({
        splitKeyRef, splitRef, viewsRef, tabsRef, activeIdRef, activateWithNavigation,
    });

    // Per-tab dirty / error state and reload controls, reported by the views.
    const { dirtyIds, errorIds, dirtyIdsRef, handleDirtyChange, handleErrorChange } = useTabDirtyAndErrorState(promote);
    const { reloadControls, handleReloadControl } = useTabReloadControls();
    const { navigateBrowser, followBrowserPage } = usePanelBrowserPages({
        workspaceId, chatId, state, open, updateBrowser, targetOptions, browserOwner, openGitDetail,
    });

    // ── Close guard (AC-05) ──

    const {
        handleTerminalSessions, saveHandlers, handleRegisterSave, pendingPreviewOpen, closedTabScopeKey,
        closeTab, requestClose, requestBulkClose,
        pendingClose, closeError, closeBusy, cancelClose, confirmClose,
        pendingDirty, dirtySaving, dirtyError, cancelDirtyClose, discardAndClose, saveAndClose,
    } = usePanelTabClosing({
        workspaceId, chatId, isOpen, tabs, active, activate, close, splitKeyRef, splitRef, tabsRef, navigationControllers,
        panelRootRef, dirtyIdsRef, setMountedIds, userTabCount, modeColumnVisible, hostOwnsVisibility, setHostActiveId,
        hostTabs, fullWidth, onHide,
    });

    const { treeRevealRequest, setTreeRevealRequest } = usePanelTreeReveal({
        workspaceId, routingRef, chatId, dock, targetOptions, tree, modeColumnVisible, showExplorer, gitActive, setGitExplorerOpen,
    });
    const { handleTabMenuAction, setFocusTabId } = usePanelTabMenuActions({
        chatId, dock, panelRootRef, tabs, dirtyIds, promote, openBeside, requestClose, requestBulkClose,
        rootPathForTab, openToSide, showExplorer, setTreeRevealRequest, addToast,
    });

    const {
        navigateFileHistory, openFileForOwner, openTreeFile, openBreadcrumbFile, openSearchMatch,
        openNavigationFile, openNavigationExternal, recordExplorerRoute,
    } = usePanelFileOpening({
        workspaceId, routingRef, chatId, dock, active, activeId, activate, open, openPreview, previewToReplace,
        navigationHistoryRef, setNavigationHistory, pendingNavigationReason, navigationControllers, pendingReplay,
        activeIdRef, tabsRef, restoreNavigationLocation, prepareFileNavigation, pendingPreviewOpen, requestClose, closeTab,
        targetRoutingRef, targetLabel, setNavigatorRequested, showExplorer, setTreeRevealRequest, dirtyIds, errorIds, fileIdentity,
    });

    const quickOpen = usePanelQuickOpen({
        routingRef, repoGroup, dock, targetRoutingRef, targetLabel, showExplorer, openTreeFile, openNavigationFile, openFileForOwner,
    });
    const {
        quickOpenVisible, setQuickOpenVisible, paletteMode, exactOpenVisible, setExactOpenVisible,
        handleQuickOpenSelect, handlePanelFileSelect,
    } = quickOpen;

    usePanelKeyboard({
        workspaceId, repoGroup, dock, panelRootRef, active, activeId, modeColumnVisible, requestClose, navigateFileHistory, ...quickOpen,
    });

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

    const { settingsAvailable, resolveCocPage, cocOpenRequests, openCocPage } = usePanelCocPages({
        workspaceId, routingRef, chatId, dock, state, tabs, automationId, activate, open, targetRoutingRef, targetLabel, settingsOwner, setMenuOpen,
    });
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
                    'group relative flex w-2 flex-shrink-0 cursor-col-resize items-center justify-center border-x border-line dark:border-[#333]',
                    'hover:bg-accent/15 active:bg-accent/25 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40 transition-colors',
                    isDragging && 'bg-accent/20',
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
                <span className="h-full w-px bg-[#c8c8c8] dark:bg-[#5a5a5a] group-hover:w-[2px] group-hover:bg-accent transition-all" />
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
                                className="flex w-8 flex-shrink-0 cursor-pointer items-center justify-center border-none bg-transparent text-sm text-ink-soft hover:text-[#1f1f1f] dark:text-ink-dark-muted dark:hover:text-white">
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
                        <div className="flex h-11 flex-shrink-0 items-center border-b border-line bg-panel px-2 dark:border-line-dark dark:bg-panel-dark">
                            <button type="button" className="touch-target flex items-center gap-1 rounded px-2 text-sm text-accent dark:text-accent-dark"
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
                            className="flex h-[24px] flex-shrink-0 border-b border-[#e5e5e5] bg-[#f8f8f8] text-[11px] dark:border-[#333] dark:bg-panel-dark"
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
                                            focused ? 'border-accent dark:border-accent-dark' : 'border-transparent',
                                        )}
                                        style={pane === 'left'
                                            ? { flex: `0 0 ${splitLeftBasis}`, marginRight: SOURCE_SPLIT_DIVIDER_WIDTH }
                                            : { flex: '1 1 0' }}
                                        data-testid={`unified-panel-split-pane-header-${pane}`}
                                        data-focused={focused ? 'true' : 'false'}
                                    >
                                        <button
                                            type="button"
                                            className="min-w-0 flex-1 truncate border-none bg-transparent p-0 text-left text-[#3b3b3b] dark:text-ink-dark"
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
                                            className="flex h-4 w-4 flex-shrink-0 items-center justify-center rounded border-none bg-transparent p-0 text-ink-soft hover:bg-black/10 dark:text-ink-dark-muted dark:hover:bg-white/10"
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
                            <p className="text-xs text-ink-soft dark:text-ink-dark-muted">{tr('repoDetail.nothingOpenInThisPanel')}</p>
                            <button
                                type="button"
                                data-testid="unified-panel-empty-open"
                                onClick={toggleMenu}
                                className={cn(
                                    'tap-target rounded border border-[#c8c8c8] px-2.5 py-1 text-xs text-[#1f1f1f] hover:bg-hover',
                                    'focus:outline-none focus-visible:ring-2 focus-visible:ring-accent/40',
                                    'dark:border-line-dark dark:text-ink-dark dark:hover:bg-[#37373d]',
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
                                    pane !== null && pane === split?.focus && 'ring-1 ring-inset ring-accent/50 dark:ring-accent-dark/50',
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
                            className="flex-shrink-0 cursor-col-resize bg-[#e5e5e5] hover:bg-accent/40 focus-visible:bg-accent/60 focus-visible:outline-none dark:bg-[#333]"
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
                                split.focus === 'right' && 'ring-1 ring-inset ring-accent/50 dark:ring-accent-dark/50',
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
                                    ? 'border-accent bg-accent/15 text-accent dark:border-accent-dark dark:text-accent-dark'
                                    : 'border-transparent bg-accent/5 text-transparent',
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
                                    'group relative flex w-1.5 flex-shrink-0 cursor-col-resize items-center justify-center border-l border-line dark:border-[#333]',
                                    'hover:bg-accent/15 active:bg-accent/25 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40 transition-colors',
                                    treeResize.isDragging && 'bg-accent/20',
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
                                    <div className="flex min-h-0 flex-1 items-start p-3 text-[12.5px] text-ink-soft dark:text-ink-dark-soft" data-testid="unified-panel-no-files">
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
