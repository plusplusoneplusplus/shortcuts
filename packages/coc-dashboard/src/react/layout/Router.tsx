/**
 * Router — hash-based routing for the SPA tabs.
 *
 * Route parsing, canonicalization, and hash building live in `dashboardRoutes`; this component reads `location.hash`,
 * resolves it into typed effects via `resolveDashboardRoute`, and applies them. Those helpers are re-exported here so
 * existing importers keep working.
 */

import { buildWorkResourceHash } from './workResourceRoute';
import { recordChatSelection, moveChatSelection, type ChatSelectionHistoryByWorkspace } from './chatSelectionHistory';
import { useCocClient } from '../repos/cloneRouting';
import { workspaceReadCacheKey, workspaceReadSource } from '../api/workspaceReads';
import { useRepoQueueJobs } from '../queue/hooks/useRepoQueueStats';
import { ensureQueueProcessId } from '../utils/queue-process-id';
import { queueJobHash } from '../queue/queueJobRoute';
import { isEditableTarget } from '../hooks/useScopedFindShortcut';
import { useEffect, useLayoutEffect, useCallback, useRef, useState } from 'react';
import { DashboardChatReferenceRoute } from './DashboardChatReferenceRoute';
import { ProcessLinkRoute } from './ProcessLinkRoute';
import { useApp } from '../contexts/AppContext';
import { useVisibleDashboardTab } from './useVisibleDashboardTab';
import { useProjectsShellEnabled } from '../hooks/feature-flags/useProjectsShellEnabled';
import { useQueue } from '../contexts/QueueContext';
import { ReposView } from '../repos';
import { isTerminalEnabled, isDreamsEnabled } from '../utils/config';
import { splitWorkspaceLeftCollapsedStorageKey, toggleLeftCollapsed } from '../features/repo-detail/WorkspaceLeftCollapse';
import { toggleWorkspaceDockOpen } from '../features/repo-detail/WorkspaceDockToggle';
import type { DashboardTab, RepoSubTab } from '../types/dashboard';
import { getWorkspaceIdFromSelectionId, parseRemoteCloneKey } from '../repos/cloneIdentity';
import { isRepoGroupWorkspaceId, isVirtualWorkspaceId } from '../repos/virtualWorkspaceIds';
import {
    resolveDashboardRoute,
    applyRouteEffects,
    buildRepoSubTabSuffix,
    resolveChatSubTab,
    type RouteContext,
} from './dashboardRoutes';
import { tr } from '../../i18n';
import { hasInvalidHashPath, invalidExplorerOwner } from './routePath';

// Re-export the route registry (parsers, builders, canonicalizers) so existing
// importers that reach for them via `layout/Router` keep working unchanged.
export * from './dashboardRoutes';

// Admin (and the tool routes it embeds — memory/skills/logs/stats/servers/dreams-admin) no longer render as top-level
// views. `App` mounts them in the admin overlay dialog instead, and this router keeps showing whatever view the user
// was on so it stays mounted (and scrolled) behind the dialog.

function StubView({ id, label }: { id: string; label: string }) {
    return <div id={id}>{label}</div>;
}

export const REPO_TAB_SHORTCUTS: Record<string, RepoSubTab> = {
    g: 'git',
    e: 'explorer',
    a: 'chats',
    s: 'schedules',
    d: 'dreams',
};

/** My Work / My Life keep page-level Notes and Settings; repos and groups open them in the right panel. */
export const VIRTUAL_WORKSPACE_TAB_SHORTCUTS: Record<string, RepoSubTab> = {
    n: 'notes',
    c: 'settings',
};

export function Router() {
    const [invalidHash, setInvalidHash] = useState(false);
    const [referenceHash, setReferenceHash] = useState<string | null>(() =>
        location.hash === '#chat-references' || location.hash.startsWith('#chat-references/') ? location.hash : null);
    const [processLinkHash, setProcessLinkHash] = useState<string | null>(() => null);
    const { state, dispatch } = useApp();
    const { state: queueState, dispatch: queueDispatch, chatArchiveSnapshots } = useQueue();
    const client = useCocClient(state.selectedRepoId ?? undefined);
    const workspaceId = state.selectedRepoId ? getWorkspaceIdFromSelectionId(state.selectedRepoId) : '';
    const queueJobs = useRepoQueueJobs(workspaceId, client, state.selectedRepoId ?? undefined);
    const source = workspaceReadSource(client);
    const history = queueState.repoHistoryMap?.[workspaceReadCacheKey(workspaceId, source)];
    // Match the sidebar's owner checks: unresolved remote routes cannot use local snapshots.
    const historyMatchesOwner = !(parseRemoteCloneKey(state.selectedRepoId) && !client.options?.baseUrl)
        && (history?.source ? history.source === source : !client.options?.baseUrl);
    const chatSelectionHistoryRef = useRef<ChatSelectionHistoryByWorkspace>(new Map());
    const selectedChatId = state.selectedRepoId
        ? queueState.selectedTaskIdByRepo?.[state.selectedRepoId]
        : null;
    useLayoutEffect(() => {
        if (state.activeTab !== 'repos' || !state.selectedRepoId || referenceHash !== null) return;
        chatSelectionHistoryRef.current = recordChatSelection(
            chatSelectionHistoryRef.current, state.selectedRepoId, selectedChatId,
        );
    }, [state.activeTab, state.selectedRepoId, selectedChatId, referenceHash]);
    const processDeepLinkContextRef = useRef({
        queueState,
        selectedRepoId: state.selectedRepoId,
    });
    const repoRouteStateRef = useRef(state.repoRouteState);
    const repoTabStateRef = useRef(state.repoTabState);
    const projectsShellRef = useRef(false);
    projectsShellRef.current = useProjectsShellEnabled();
    // Admin hashes open the overlay dialog without replacing the page, so the
    // view to render is the last non-admin tab, not `state.activeTab`.
    const renderedTab = useVisibleDashboardTab();
    processDeepLinkContextRef.current = {
        queueState,
        selectedRepoId: state.selectedRepoId,
    };
    repoRouteStateRef.current = state.repoRouteState;
    repoTabStateRef.current = state.repoTabState;

    const switchTab = useCallback((tab: string) => {
        dispatch({ type: 'SET_ACTIVE_TAB', tab: tab as DashboardTab });
    }, [dispatch]);

    // Register global switchTab for backward compat with legacy modules
    useEffect(() => {
        (window as any).switchTab = switchTab;
        return () => { delete (window as any).switchTab; };
    }, [switchTab]);

    // Handle hash changes — resolve the current hash into typed route effects and apply them. useLayoutEffect fires
    // synchronously before browser paint so the correct repo/section is already set on the first visible render,
    // preventing a blank-page flash when navigating directly to a deep-link (e.g. on refresh).
    useLayoutEffect(() => {
        const handleHash = () => {
            const explorerOwner = invalidExplorerOwner(location.hash);
            setInvalidHash(!location.hash.startsWith('#chat-references/')
                && hasInvalidHashPath(location.hash) && (explorerOwner === null || isRepoGroupWorkspaceId(explorerOwner)));
            const deepLinkContext = processDeepLinkContextRef.current;
            const ctx: RouteContext = {
                queueState: deepLinkContext.queueState,
                selectedRepoId: deepLinkContext.selectedRepoId,
                repoRouteState: repoRouteStateRef.current,
                repoTabState: repoTabStateRef.current,
                projectsShell: projectsShellRef.current,
            };
            const resolution = resolveDashboardRoute(location.hash, ctx);
            setReferenceHash(resolution.chatReference !== undefined ? location.hash : null);
            setProcessLinkHash(resolution.processLink ?? null);
            applyRouteEffects(resolution.effects, { dispatch, queueDispatch });
        };
        handleHash();
        window.addEventListener('hashchange', handleHash);
        return () => window.removeEventListener('hashchange', handleHash);
    }, [dispatch, queueDispatch]);

    // Keyboard shortcuts for repo sub-tabs: Alt+<letter> → switches to the corresponding sub-tab (see
    // REPO_TAB_SHORTCUTS) Alt+Q → opens the Queue Task dialog for the selected repo
    useEffect(() => {
        const handler = (e: KeyboardEvent) => {
            if (referenceHash !== null) return;
            if (state.activeTab !== 'repos' || !state.selectedRepoId) return;
            // Literal Ctrl on every platform; match the character, not a layout-specific key position.
            if (e.ctrlKey && !e.altKey && !e.shiftKey && !e.metaKey && (e.key === '[' || e.key === ']')) {
                if (e.defaultPrevented || e.isComposing || e.keyCode === 229) return;
                const element = e.target instanceof Element ? e.target : null;
                if (element?.closest('.monaco-editor')) return;
                const inComposer = element?.closest('[contenteditable="true"]')
                    ?.closest('[data-testid="chat-input-stack"]');
                if (isEditableTarget(e.target) && !inComposer) return;
                const cacheKey = workspaceReadCacheKey(workspaceId, source);
                const next = moveChatSelection(
                    chatSelectionHistoryRef.current, state.selectedRepoId,
                    e.key === '[' ? -1 : 1,
                    chatId => {
                        // Optimistic sidebar actions precede the next history snapshot.
                        if (chatArchiveSnapshots && [...chatArchiveSnapshots.values()].some(snapshot =>
                            snapshot.cacheKey === cacheKey && snapshot.archivedIds.includes(chatId))) return false;
                        const inQueue = [...queueJobs.running, ...queueJobs.queued].some(job =>
                            (job.processId ?? ensureQueueProcessId(job.id)) === chatId);
                        const inHistory = historyMatchesOwner && history?.items.some(item => item.id === chatId && !item.archived);
                        return !!(inQueue || inHistory);
                    },
                );
                if (next === chatSelectionHistoryRef.current) return;
                const entry = next.get(state.selectedRepoId)!;
                const chatId = entry.entries[entry.index];
                chatSelectionHistoryRef.current = next;
                e.preventDefault();
                location.hash = queueJobHash(state.selectedRepoId, { id: chatId, processId: chatId }, resolveChatSubTab());
                return;
            }
            const target = e.target as HTMLElement;
            if (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable) return;

            // Cmd/Ctrl+B → collapse/expand the whole left workspace sidebar in the split layout. Input-guarded +
            // repo-scoped (both above); only wired when the split panel is on screen.
            if ((e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey && (e.key === 'b' || e.key === 'B')) {

                e.preventDefault();
                const wsId = getWorkspaceIdFromSelectionId(state.selectedRepoId);
                toggleLeftCollapsed(splitWorkspaceLeftCollapsedStorageKey(wsId));
                return;
            }

            // Cmd/Ctrl+\ → show/hide the workspace right panel. Matches the physical
            // key so layouts without a direct backslash (e.g. German) still work.
            if ((e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey && e.code === 'Backslash') {
                e.preventDefault();
                toggleWorkspaceDockOpen(getWorkspaceIdFromSelectionId(state.selectedRepoId));
                return;
            }

            if (e.altKey && !e.ctrlKey && !e.metaKey) {
                const letter = e.code.replace('Key', '').toLowerCase();
                if (!isVirtualWorkspaceId(state.selectedRepoId) && letter === 'r') {
                    e.preventDefault();
                    location.hash = buildWorkResourceHash(state.selectedRepoId, 'pull-requests');
                    return;
                }
                if (letter === 'q') {
                    e.preventDefault();
                    queueDispatch({ type: 'OPEN_DIALOG', workspaceId: getWorkspaceIdFromSelectionId(state.selectedRepoId) });
                    return;
                }
                const rawTab = (isVirtualWorkspaceId(state.selectedRepoId) ? VIRTUAL_WORKSPACE_TAB_SHORTCUTS[letter] : undefined)
                    ?? REPO_TAB_SHORTCUTS[letter];
                if (rawTab) {
                    if (rawTab === 'terminal' && !isTerminalEnabled()) return;
                    if (rawTab === 'dreams' && !isDreamsEnabled()) return;
                    // The 'chats' shortcut maps to the chat surface, whose canonical
                    // sub-tab key differs by layout mode (`'activity'` in classic).
                    const tab: RepoSubTab = rawTab === 'chats' ? resolveChatSubTab() : rawTab;
                    e.preventDefault();
                    // Git and Explorer routes address the panel, keeping the workspace visible.
                    // Virtual workspaces (My Work, My Life) keep Git as a real page.
                    const panelOwned = tab === 'explorer' || (tab === 'git' && !isVirtualWorkspaceId(state.selectedRepoId));
                    dispatch({ type: 'SET_REPO_SUB_TAB', tab: panelOwned ? resolveChatSubTab() : tab });
                    const selectedTaskId = queueState.selectedTaskIdByRepo?.[state.selectedRepoId] ?? queueState.selectedTaskId;
                    location.hash = '#repos/' + encodeURIComponent(state.selectedRepoId) + buildRepoSubTabSuffix(tab, state, selectedTaskId);
                }
            }
        };
        document.addEventListener('keydown', handler);
        return () => document.removeEventListener('keydown', handler);
    }, [
        referenceHash,
        queueJobs,
        history,
        historyMatchesOwner,
        chatArchiveSnapshots,
        workspaceId,
        source,
        dispatch,
        queueDispatch,
        queueState.selectedTaskId,
        queueState.selectedTaskIdByRepo,
        state.activeTab,
        state.selectedNotePath,
        state.selectedRepoId,
        state.settingsSection,
    ]);

    if (referenceHash !== null) return <DashboardChatReferenceRoute key={referenceHash} hash={referenceHash} />;
    if (processLinkHash !== null) return <ProcessLinkRoute key={processLinkHash} hash={processLinkHash} />;

    // `renderedTab` (above) is the last non-admin view, so it stays mounted — and keeps its scroll position — behind
    // the admin dialog, and is simply revealed again on close.
    if (renderedTab === 'reports') {
        return invalidHash
            ? <div role="alert" className="p-4 text-sm text-[#d32f2f]">{tr('layout.invalidLink')}</div>
            : <StubView id="view-reports" label={tr('layout.reports')} />;
    }
    return <div className="flex h-full min-h-0 flex-col">
        {invalidHash && <div role="alert" className="p-4 text-sm text-[#d32f2f]">{tr('layout.invalidLink')}</div>}
        <div className="min-h-0 flex-1"><ReposView /></div>
    </div>;
}
