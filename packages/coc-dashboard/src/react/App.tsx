/**
 * App — root React component.
 * Wraps providers around the layout shell.
 */

import { useEffect, useCallback, useState, useRef, useMemo, lazy, Suspense } from 'react';
import { AppProvider, useApp } from './contexts/AppContext';
import { QueueProvider, useQueue } from './contexts/QueueContext';
import { useQueueBootstrap } from './contexts/useQueueBootstrap';
import { WorkItemProvider, useWorkItems } from './contexts/WorkItemContext';
import { ReposProvider } from './contexts/ReposContext';
import { NotificationProvider, useNotifications } from './contexts/NotificationContext';
import { ToastProvider } from './contexts/ToastContext';
import { MinimizedDialogsProvider, useMinimizedDialog, MinimizedDialogsTray } from './contexts/MinimizedDialogsContext';
import { PopOutProvider } from './contexts/PopOutContext';
import { MarkdownPopOutProvider } from './contexts/MarkdownPopOutContext';
import { GitReviewPopOutProvider } from './contexts/GitReviewPopOutContext';
import { FloatingChatsProvider } from './contexts/FloatingChatsContext';
import { ThemeProvider } from './layout/ThemeProvider';
import { TopBar } from './layout/TopBar';
import { GlobalStatusDock } from './layout/GlobalStatusDock';
import { SecurityBanner } from './layout/SecurityBanner';
import { ServerUpdateBanner } from './layout/server-update/ServerUpdateBanner';
import { useServerUpdateNotice } from './layout/server-update/useServerUpdateNotice';
import { BottomNav } from './layout/BottomNav';
import { MobileScopeBar } from './layout/MobileScopeBar';
import { Router } from './layout/Router';
import { FloatingChatManager } from './layout/FloatingChatManager';
import { useWebSocket } from './hooks/useWebSocket';
import { getCocClientFor } from './api/cocClient';
import { getUserPreferences } from './api/settings';
import { workspaceReadSource } from './api/workspaceReads';
import { getCocClientForWorkspace, resolveCloneRoute, subscribeCloneBaseUrl } from './repos/cloneRegistry';
import { getWorkspaceIdFromSelectionId } from './repos/cloneIdentity';
import { RemoteCloneEventBridge } from './features/remote-shell/RemoteCloneEventBridge';
import { ToastContainer, useToast } from './ui';
import { BrowserControlSwitchBackNotices } from './shared/file-path/BrowserControlSwitchBackNotice';
import { FloatingBrowserNavigationPrompts } from './shared/file-path/BrowserNavigationApprovalCard';
import { toForwardSlashes } from '@plusplusoneplusplus/coc-core/platform/path-utils';
import { MarkdownReviewDialog } from './processes/MarkdownReviewDialog';
import { EnqueueDialog } from './queue/EnqueueDialog';
import { RunScriptDialog } from './queue/RunScriptDialog';
import {
    resolveMarkdownReviewTarget,
    resolveWorkspaceForPath,
    type WorkspaceLike,
} from './shared/markdown-review/resolveMarkdownReviewTarget';
import { withRemoteWorkspaces } from './repos/workspacesWithRemote';
import { buildNotificationEntry } from './utils/build-notification-entry';
import { WelcomeTour } from './welcome/WelcomeTour';
import { QuickSwitcher } from './layout/quick-switcher/QuickSwitcher';
import { ProjectsShell } from './features/projects-shell/ProjectsShell';
import { shellRouteSelectionId } from './features/projects-shell/projectsModel';
import { useProjectsShellEnabled } from './hooks/feature-flags/useProjectsShellEnabled';
import { SHOW_WELCOME_TUTORIAL } from './featureFlags';
import { ErrorBoundary } from './ui/ErrorBoundary';
import { resolveWorkItemOriginId } from './features/work-items/workItemOriginScope';
import { useEnforceWindowLock } from './features/scope-window/useWindowLock';

import { ContainerAgentProvider } from './contexts/ContainerAgentContext';
import { useAdminDialogRoute } from './admin/useAdminDialogRoute';
import { isAdminShellHash } from './admin/adminDialogRoute';
import { workspacesApi } from './api/workspaces';

// Admin is an overlay dialog, not a route. Lazy so the (large) admin shell
// stays out of the initial bundle even though the host is always mounted.
const AdminDialog = lazy(() => import('./admin/AdminDialog').then(m => ({ default: m.AdminDialog })));

interface MarkdownReviewDialogState {
    open: boolean;
    minimized: boolean;
    scrollTop: number;
    wsId: string | null;
    filePath: string | null;
    displayPath: string | null;
    fetchMode: 'tasks' | 'auto';
    taskRootPath?: string | null;
}

// `resolveWorkspaceForPath` / `WorkspaceLike` live in the shared markdown-review
// helper now; re-export here so existing test imports keep resolving.
export { resolveWorkspaceForPath };
export type { WorkspaceLike };

const ACTIVE_WORKSPACE_CLIENT_ID_KEY = 'coc-dashboard-active-workspace-client-id';
const ACTIVE_WORKSPACE_REPORT_INTERVAL_MS = 60 * 1000;

function generateDashboardClientId(): string {
    const randomId = globalThis.crypto?.randomUUID?.();
    if (randomId) return `dashboard-${randomId}`;
    return `dashboard-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
}

/* @internal – exported for testing only */
export function getDashboardClientId(): string {
    try {
        const existing = sessionStorage.getItem(ACTIVE_WORKSPACE_CLIENT_ID_KEY);
        if (existing) return existing;
        const generated = generateDashboardClientId();
        sessionStorage.setItem(ACTIVE_WORKSPACE_CLIENT_ID_KEY, generated);
        return generated;
    } catch {
        return generateDashboardClientId();
    }
}


/* @internal – exported for testing only */
export function getFileName(path: string): string {
    return toForwardSlashes(path).split('/').pop() || path;
}


function AppInner() {
    const { state: appState, dispatch: appDispatch } = useApp();
    const { dispatch: queueDispatch } = useQueue();
    const { dispatch: workItemDispatch } = useWorkItems();
    const { addNotification } = useNotifications();
    const { toasts, addToast, removeToast } = useToast();
    const prevWsStatusRef = useRef(appState.wsStatus);
    const hasConnectedRef = useRef(false);
    // Pop-out lock: if this window carries `?window=<id>`, pin it to that scope
    // (force hash + set the OS window title). No-op in the main (unlocked) window.
    useEnforceWindowLock();
    const seenProcessIdsRef = useRef(new Set<string>());
    const [reviewDialog, setReviewDialog] = useState<MarkdownReviewDialogState>({
        open: false,
        minimized: false,
        scrollTop: 0,
        wsId: null,
        filePath: null,
        displayPath: null,
        fetchMode: 'auto',
    });

    const applyGlobalPreferences = useCallback((prefRes: any) => {
        appDispatch({
            type: 'SET_WELCOME_PREFERENCES',
            payload: {
                hasSeenWelcome: prefRes.hasSeenWelcome,
                onboardingProgress: prefRes.onboardingProgress,
                dismissedTips: prefRes.dismissedTips,
                activityFilters: prefRes.activityFilters,
            },
        });
        if (typeof prefRes.reposSidebarCollapsed === 'boolean') {
            appDispatch({ type: 'SET_REPOS_SIDEBAR_COLLAPSED', value: prefRes.reposSidebarCollapsed });
            try { localStorage.setItem('coc-repos-sidebar-collapsed', String(prefRes.reposSidebarCollapsed)); } catch { /* SSR / test */ }
        }
    }, [appDispatch]);

    const loadGlobalPreferences = useCallback(async (markFailure: boolean) => {
        const prefRes = await getUserPreferences().catch(() => null);
        if (prefRes) {
            applyGlobalPreferences(prefRes);
            return true;
        }

        if (markFailure) {
            appDispatch({ type: 'SET_PREFERENCES_LOAD_FAILED' });
        }
        return false;
    }, [appDispatch, applyGlobalPreferences]);

    const bootstrapQueue = useQueueBootstrap();
    const serverUpdate = useServerUpdateNotice();
    const checkServerUpdate = serverUpdate.check;

    const handleConnect = useCallback(async () => {
        await Promise.all([
            bootstrapQueue(),
            loadGlobalPreferences(false),
            // A (re)connect may reach a restarted server with new code.
            checkServerUpdate(),
        ]);
    }, [bootstrapQueue, loadGlobalPreferences, checkServerUpdate]);

    const getWorkItemEventScopeIds = useCallback((scopeId: string): string[] => {
        const ids = new Set<string>([scopeId]);
        const workspace = (appState.workspaces as Array<WorkspaceLike & { remoteUrl?: string | null }>).find(w => w.id === scopeId);
        if (workspace) {
            ids.add(resolveWorkItemOriginId({ workspaceId: workspace.id, remoteUrl: workspace.remoteUrl ?? null }));
        }
        return [...ids];
    }, [appState.workspaces]);

    const onMessage = useCallback((msg: any, baseUrl?: string) => {
        if (!msg || !msg.type) return;

        // Rebroadcast cron-* WebSocket messages as a generic custom event so
        // useCrons / useAllCrons hooks refresh without each switch case here.
        if (typeof msg.type === 'string' && msg.type.startsWith('cron-')) {
            window.dispatchEvent(new CustomEvent('coc-ws-message', { detail: msg }));
        }

        switch (msg.type) {
            case 'process-added':
                if (msg.process && !baseUrl) appDispatch({ type: 'PROCESS_ADDED', process: msg.process });
                break;
            case 'process-updated':
                if (msg.process) {
                    if (!baseUrl) appDispatch({ type: 'PROCESS_UPDATED', process: msg.process });
                    const terminalStatuses = ['completed', 'failed', 'cancelled'];
                    if (terminalStatuses.includes(msg.process.status)) {
                        appDispatch({ type: 'INVALIDATE_CONVERSATION', processId: msg.process.id });
                        if (!seenProcessIdsRef.current.has(msg.process.id)) {
                            seenProcessIdsRef.current.add(msg.process.id);
                            // Resolve workspace for both display name and ID.
                            const wsId = msg.process.workspaceId;
                            const ws = wsId
                                ? (appState.workspaces as WorkspaceLike[]).find(w => w.id === wsId)
                                : undefined;
                            // Fallback: longest-prefix match on workingDirectory.
                            const resolvedWs = ws
                                ?? (msg.process.workingDirectory
                                    ? resolveWorkspaceForPath(msg.process.workingDirectory, appState.workspaces as WorkspaceLike[])
                                    : null);
                            const wsName: string | undefined = msg.process.workspaceName
                                ?? resolvedWs?.name
                                ?? (resolvedWs?.rootPath ? resolvedWs.rootPath.replace(/\\/g, '/').split('/').pop() : undefined);
                            const effectiveWsId = msg.process.workspaceId ?? resolvedWs?.id;
                            addNotification(buildNotificationEntry(msg.process, wsName, effectiveWsId));
                        }
                    }
                }
                break;
            case 'process-removed':
                if (msg.processId && !baseUrl) appDispatch({ type: 'PROCESS_REMOVED', processId: msg.processId });
                break;
            case 'processes-cleared':
                if (!baseUrl) {
                    appDispatch({ type: 'PROCESSES_CLEARED' });
                    seenProcessIdsRef.current.clear();
                }
                break;
            case 'queue-updated':
                if (msg.queue) {
                    if (msg.queue.repoId) {
                        queueDispatch({ type: 'REPO_QUEUE_UPDATED', repoId: String(msg.queue.repoId),
                            queue: msg.queue, source: workspaceReadSource(getCocClientFor(baseUrl)) });
                    } else if (!baseUrl) {
                        queueDispatch({ type: 'QUEUE_UPDATED', queue: msg.queue });
                    }
                }
                break;
            case 'drain-start':
                queueDispatch({ type: 'DRAIN_START', queued: msg.queued || 0, running: msg.running || 0 });
                break;
            case 'drain-progress':
                queueDispatch({ type: 'DRAIN_PROGRESS', queued: msg.queued || 0, running: msg.running || 0 });
                break;
            case 'drain-complete':
            case 'drain-timeout':
                queueDispatch({ type: 'DRAIN_COMPLETE' });
                break;
            case 'tasks-changed':
                if (msg.workspaceId) {
                    window.dispatchEvent(new CustomEvent('tasks-changed', { detail: { wsId: msg.workspaceId } }));
                }
                break;
            case 'schedule-added':
            case 'schedule-updated':
            case 'schedule-removed':
            case 'schedule-triggered':
            case 'schedule-run-complete':
                window.dispatchEvent(new CustomEvent('schedule-changed', { detail: msg }));
                break;
            case 'notes-changed':
                if (msg.workspaceId) {
                    window.dispatchEvent(new CustomEvent('notes-changed', { detail: { wsId: msg.workspaceId, changedPaths: (msg as any).changedPaths ?? [] } }));
                }
                break;
            case 'work-item-added':
                if (msg.workspaceId && msg.item) {
                    for (const scopeId of getWorkItemEventScopeIds(String(msg.workspaceId))) {
                        workItemDispatch({ type: 'WORK_ITEM_ADDED', repoId: scopeId, item: msg.item });
                    }
                }
                break;
            case 'work-item-updated':
                if (msg.workspaceId && msg.item) {
                    for (const scopeId of getWorkItemEventScopeIds(String(msg.workspaceId))) {
                        workItemDispatch({ type: 'WORK_ITEM_UPDATED', repoId: scopeId, item: msg.item });
                    }
                }
                break;
            case 'work-item-removed':
                if (msg.workspaceId && msg.itemId) {
                    for (const scopeId of getWorkItemEventScopeIds(String(msg.workspaceId))) {
                        workItemDispatch({ type: 'WORK_ITEM_REMOVED', repoId: scopeId, id: msg.itemId });
                    }
                }
                break;
            case 'ralph-session-complete':
                window.dispatchEvent(new CustomEvent('ralph-session-complete', { detail: { repoId: msg.repoId } }));
                break;
            case 'ralph-session-awaiting-input':
                window.dispatchEvent(new CustomEvent('ralph-session-awaiting-input', {
                    detail: { repoId: msg.workspaceId, sessionId: msg.sessionId },
                }));
                break;
        }
    }, [appDispatch, queueDispatch, workItemDispatch, appState.workspaces, addNotification, getWorkItemEventScopeIds]);

    const { connect, status: wsStatus } = useWebSocket({ onMessage, onConnect: handleConnect });

    // Sync WebSocket connection status into AppContext
    useEffect(() => {
        appDispatch({ type: 'SET_WS_STATUS', status: wsStatus });
    }, [wsStatus, appDispatch]);

    // Toast on disconnect/reconnect transitions
    useEffect(() => {
        const prev = prevWsStatusRef.current;
        prevWsStatusRef.current = wsStatus;
        if (prev === 'open' && (wsStatus === 'closed' || wsStatus === 'reconnecting')) {
            addToast('Connection lost — reconnecting…', 'error');
        } else if (wsStatus === 'open' && hasConnectedRef.current && prev !== 'open') {
            addToast('Reconnected', 'success');
        }
        if (wsStatus === 'open') {
            hasConnectedRef.current = true;
        }
    }, [wsStatus, addToast]);

    // Bootstrap: fetch preferences and connect WebSocket.
    // Process summaries are fetched by ReposContext.fetchRepos (single global call).
    useEffect(() => {
        async function bootstrap() {
            await loadGlobalPreferences(true);
            connect();
        }
        bootstrap();
    }, [connect, loadGlobalPreferences]);

    // The Projects look routes from the hash and never sets `selectedRepoId`,
    // so there the open project comes from the hash.
    const projectsShell = useProjectsShellEnabled();
    // Admin overlays the current view, so an admin hash keeps the project underneath.
    const [shellHash, setShellHash] = useState(() => window.location.hash);
    useEffect(() => {
        if (!projectsShell) return;
        const onChange = () => { if (!isAdminShellHash(window.location.hash)) setShellHash(window.location.hash); };
        onChange();
        window.addEventListener('hashchange', onChange);
        return () => window.removeEventListener('hashchange', onChange);
    }, [projectsShell]);
    const activeSelectionId = projectsShell
        ? shellRouteSelectionId(shellHash)
        : (typeof appState.selectedRepoId === 'string' && appState.selectedRepoId ? appState.selectedRepoId : null);

    // A remote selection's server is registered only once the remote repos
    // load, which on a cold load comes after the first render. Re-run the
    // report when its route resolves, and never send a remote id to this
    // server in the meantime (it 404s, and the remote isn't told).
    const [selectionRouteVersion, setSelectionRouteVersion] = useState(0);
    useEffect(() => {
        if (!activeSelectionId) return;
        return subscribeCloneBaseUrl(activeSelectionId, () => setSelectionRouteVersion(v => v + 1));
    }, [activeSelectionId]);

    useEffect(() => {
        const clientId = getDashboardClientId();
        const workspaceId = activeSelectionId;
        if (workspaceId && resolveCloneRoute(workspaceId).kind === 'unresolved-remote') return;

        const report = () => {
            // Route to the selected clone's server (AC-07): a remote clone's
            // active-workspace report must reach the server that owns the workspace,
            // else the local server 404s an unknown remote id. null/local → default.
            // The remote server knows the workspace by its own id, not by our
            // `remote:<serverId>:<id>` selection id.
            workspacesApi(getCocClientForWorkspace(workspaceId)).reportActiveWorkspace({
                clientId,
                workspaceId: workspaceId ? getWorkspaceIdFromSelectionId(workspaceId) : null,
            }).catch(() => {});
        };

        report();

        if (!workspaceId) return;
        const intervalId = window.setInterval(report, ACTIVE_WORKSPACE_REPORT_INTERVAL_MS);
        return () => window.clearInterval(intervalId);
    }, [activeSelectionId, selectionRouteVersion]);

    // Admin opens as an overlay dialog over the current view. The hash stays the
    // source of truth — `useAdminDialogRoute` derives "open" from it, so deep
    // links and browser back/forward drive the dialog too.
    const handleAdminOpen = useCallback(() => {
        location.hash = '#admin';
    }, []);
    const adminDialog = useAdminDialogRoute();

    useEffect(() => {
        const handleOpenMarkdownReview = (event: Event) => {
            const detail = (event as CustomEvent<{ filePath?: string; sourceFilePath?: string; wsId?: string; taskRootPath?: string }>).detail;
            const target = resolveMarkdownReviewTarget(
                {
                    filePath: typeof detail?.filePath === 'string' ? detail.filePath : '',
                    wsId: typeof detail?.wsId === 'string' ? detail.wsId : undefined,
                    sourceFilePath: typeof detail?.sourceFilePath === 'string' ? detail.sourceFilePath : undefined,
                    taskRootPath: typeof detail?.taskRootPath === 'string' ? detail.taskRootPath : undefined,
                },
                // This handler lives ABOVE <ReposProvider>, so remote-server
                // workspaces come from the aggregation snapshot rather than the
                // repos context. Without them a remote note link resolves to
                // nothing and the dialog silently never opens.
                withRemoteWorkspaces((appState.workspaces as WorkspaceLike[]) || []),
            );
            if (!target) return;

            setReviewDialog({
                open: true,
                minimized: false,
                scrollTop: 0,
                wsId: target.wsId,
                filePath: target.filePath,
                displayPath: target.displayPath,
                fetchMode: target.fetchMode,
                taskRootPath: target.taskRootPath,
            });
        };

        window.addEventListener('coc-open-markdown-review', handleOpenMarkdownReview as EventListener);
        return () => {
            window.removeEventListener('coc-open-markdown-review', handleOpenMarkdownReview as EventListener);
        };
    }, [appState.workspaces]);

    const handleMinimizeReview = useCallback((scrollTop: number) => {
        setReviewDialog(prev => ({ ...prev, open: false, minimized: true, scrollTop }));
    }, []);

    const handleRestoreReview = useCallback(() => {
        setReviewDialog(prev => ({ ...prev, open: true, minimized: false }));
    }, []);

    const handleCloseReviewChip = useCallback(() => {
        setReviewDialog({ open: false, minimized: false, scrollTop: 0, wsId: null, filePath: null, displayPath: null, fetchMode: 'auto' });
    }, []);

    const reviewFileName = useMemo(() =>
        reviewDialog.filePath ? getFileName(reviewDialog.displayPath || reviewDialog.filePath) : '',
        [reviewDialog.filePath, reviewDialog.displayPath]
    );

    const minimizedReviewEntry = useMemo(() => {
        if (!reviewDialog.minimized || !reviewDialog.filePath) return null;
        return {
            id: 'markdown-review',
            icon: '📄',
            label: reviewFileName,
            onRestore: handleRestoreReview,
            onClose: handleCloseReviewChip,
        };
    }, [reviewDialog.minimized, reviewDialog.filePath, reviewFileName, handleRestoreReview, handleCloseReviewChip]);
    useMinimizedDialog(minimizedReviewEntry);

    return (
        <ToastProvider value={{ addToast, removeToast, toasts }}>
            <ReposProvider>
                {/* Mirror the global /ws event stream to every online remote clone
                    so their tasks transition RUNNING → COMPLETED live (renders null). */}
                <RemoteCloneEventBridge onMessage={onMessage} />
                {/* Neutral app background so the strip to the right of the
                    left-column-width GlobalStatusDock (which only spans the
                    sidebar) paints the app background rather than the bare
                    (black) window, matching the detail-pane fill on the chat
                    view. */}
                <div className="flex flex-col h-full bg-white dark:bg-[#1e1e1e]">
                    <ServerUpdateBanner
                        visible={serverUpdate.visible}
                        onReload={serverUpdate.reload}
                        onDismiss={serverUpdate.dismiss}
                    />
                    <SecurityBanner />
                    {projectsShell ? (
                        <div className="flex-1 overflow-hidden min-h-0">
                            <ProjectsShell onAdminOpen={handleAdminOpen} />
                        </div>
                    ) : (<>
                    <TopBar onAdminOpen={handleAdminOpen} />
                    <main className="flex-1 overflow-hidden min-h-0 pt-[var(--bottom-nav-height,0px)] md:pt-0">
                        <Router />
                    </main>
                    {/* Remote-first shell: the status cluster docks in a bottom
                        bar the width of the left sidebar (desktop only). Covers
                        every tab except the workspace chat/activity view, which
                        docks it in its own left-column footer so the chat detail
                        pane stays full height. Renders null in classic/mobile,
                        where TopBar keeps the top-right cluster. */}
                    <GlobalStatusDock onAdminOpen={handleAdminOpen} />
                    </>)}
                </div>
                {adminDialog.open && (
                    <Suspense fallback={null}>
                        <AdminDialog open onClose={adminDialog.close} />
                    </Suspense>
                )}
                <FloatingChatManager />
                {/* Exactly one of these renders at a time on mobile: the scope
                    bar owns the repos tab, BottomNav owns every other tab. Both
                    publish their height as `--bottom-nav-height`. */}
                {!projectsShell && <BottomNav />}
                {!projectsShell && <MobileScopeBar />}
                <ToastContainer toasts={toasts} removeToast={removeToast} />
                <BrowserControlSwitchBackNotices />
                <FloatingBrowserNavigationPrompts />
                <EnqueueDialog />
                <RunScriptDialog />
                <MarkdownReviewDialog
                    open={reviewDialog.open}
                    onClose={() => setReviewDialog(prev => ({ ...prev, open: false }))}
                    onMinimize={handleMinimizeReview}
                    wsId={reviewDialog.wsId}
                    filePath={reviewDialog.filePath}
                    displayPath={reviewDialog.displayPath}
                    fetchMode={reviewDialog.fetchMode}
                    taskRootPath={reviewDialog.taskRootPath}
                    initialScrollTop={reviewDialog.scrollTop}
                />
                <MinimizedDialogsTray />
                {SHOW_WELCOME_TUTORIAL && <WelcomeTour />}
                <QuickSwitcher />
            </ReposProvider>
        </ToastProvider>
    );
}

export function App() {
    return (
        <ErrorBoundary>
            <AppProvider>
                <ContainerAgentProvider>
                <QueueProvider>
                    <WorkItemProvider>
                    <NotificationProvider>
                        <PopOutProvider>
                            <MarkdownPopOutProvider>
                                <GitReviewPopOutProvider>
                                    <FloatingChatsProvider>
                                    <MinimizedDialogsProvider>
                                        <ThemeProvider>
                                            <AppInner />
                                        </ThemeProvider>
                                    </MinimizedDialogsProvider>
                                </FloatingChatsProvider>
                                </GitReviewPopOutProvider>
                            </MarkdownPopOutProvider>
                        </PopOutProvider>
                    </NotificationProvider>
                    </WorkItemProvider>
                </QueueProvider>
                </ContainerAgentProvider>
            </AppProvider>
        </ErrorBoundary>
    );
}
