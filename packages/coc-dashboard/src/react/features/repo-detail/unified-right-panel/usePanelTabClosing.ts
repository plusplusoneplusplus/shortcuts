/** Closing tabs: one or many, with a prompt first for running terminals and unsaved edits. */

import { useCallback, useEffect, useRef, useState } from 'react';
import { setWorkspaceDockOpen } from '../WorkspaceDockToggle';
import { shouldCollapseAfterClose } from './closeTabRouting';
import { closeServerBrowserPage } from './serverBrowser';
import { removeBrowserWebview } from './browserWebviewLayerStore';
import { closedBrowserTabScopeKey, recordClosedBrowserTab } from './unifiedClosedBrowserTabs';
import { desktopBrowserBridge } from '../../../shared/file-path/browser-bridge';
import { desktopHtmlPageBridge, HTML_PAGE_VIEW_PREFIX } from '../../../shared/file-path/html-page-bridge';
import { writeSourceSplit } from './unifiedPanelSourceSplit';
import { liveTerminalSessionIds, terminateTerminalSessions, type UnifiedTerminalSession } from './unifiedTerminalClose';
import { DIRTY_CLOSE_SAVE_FAILED, dirtyCloseLabel, needsDirtyCloseConfirm } from './unifiedDirtyClose';
import { tr } from '../../../../i18n';
import type { Dispatch, MutableRefObject, RefObject, SetStateAction } from 'react';
import type { UnifiedRightPanelProps } from './UnifiedRightPanel';
import type { useFileNavigationHistory } from './useFileNavigationHistory';
import type { PanelSourceSplit } from './usePanelSourceSplit';
import type { UnifiedPanelTabsApi } from './useUnifiedPanelTabs';

interface UsePanelTabClosingOptions extends
    Pick<UnifiedRightPanelProps, 'hostTabs' | 'fullWidth' | 'onHide'>,
    Pick<UnifiedPanelTabsApi, 'tabs' | 'active' | 'activate' | 'close'>,
    Pick<PanelSourceSplit, 'splitKeyRef' | 'splitRef'>,
    Pick<ReturnType<typeof useFileNavigationHistory>, 'tabsRef' | 'navigationControllers'> {
    workspaceId: string;
    chatId: string | null;
    isOpen: boolean;
    panelRootRef: RefObject<HTMLDivElement | null>;
    dirtyIdsRef: MutableRefObject<ReadonlySet<string>>;
    setMountedIds: Dispatch<SetStateAction<ReadonlySet<string>>>;
    /** Tabs the user opened; the always-there Automation tab does not count. */
    userTabCount: number;
    modeColumnVisible: boolean;
    hostOwnsVisibility: boolean;
    setHostActiveId: (id: string | null) => void;
}

export function usePanelTabClosing({
    workspaceId, chatId, isOpen, tabs, active, activate, close, splitKeyRef, splitRef, tabsRef, navigationControllers,
    panelRootRef, dirtyIdsRef, setMountedIds, userTabCount, modeColumnVisible, hostOwnsVisibility, setHostActiveId,
    hostTabs, fullWidth, onHide,
}: UsePanelTabClosingOptions) {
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

    return {
        handleTerminalSessions, saveHandlers, handleRegisterSave, pendingPreviewOpen, closedTabScopeKey,
        closeTab, requestClose, requestBulkClose,
        pendingClose, closeError, closeBusy, cancelClose, confirmClose,
        pendingDirty, dirtySaving, dirtyError, cancelDirtyClose, discardAndClose, saveAndClose,
    };
}

export type PanelTabClosing = ReturnType<typeof usePanelTabClosing>;
