/**
 * PopOutChatShell — standalone shell for a chat popped into a separate window.
 *
 * Bootstraps its own minimal provider stack (AppProvider, QueueProvider, ThemeProvider, ToastProvider) so it is fully
 * independent of the parent window.
 *
 * URL format: `/?workspace=<workspaceId>#popout/activity/<taskId>`
 */

import { useEffect, useRef, useCallback, useMemo } from 'react';
import { AppProvider } from '../contexts/AppContext';
import { QueueProvider } from '../contexts/QueueContext';
import { ReposProvider } from '../contexts/ReposContext';
import { useQueueBootstrap } from '../contexts/useQueueBootstrap';
import { ThemeProvider } from './ThemeProvider';
import { ToastProvider } from '../contexts/ToastContext';
import { ChatPreferencesProvider } from '../contexts/ChatPreferencesContext';
import { ToastContainer, useToast } from '../ui';
import { useCopyFailureToast } from '../hooks/ui/useCopyFailureToast';
import { ChatDetail } from '../features/chat/ChatDetail';
import { usePopOutChannel, type PopOutMessage } from '../features/chat/hooks/usePopOutChannel';
import { getHostname } from '../utils/config';
import { registerCloneBaseUrls } from '../repos/cloneRegistry';
import { WorkspaceOwnerContext } from '../repos/workspaceOwnerContext';
import { parseRemoteCloneKey } from '../repos/cloneIdentity';
import { tr } from '../../i18n';
import { decodeSegment, hasInvalidHashPath } from './routePath';
import { useLocationHash } from './useLocationHash';

// ── URL parsing ────────────────────────────────────────────────────────────────

export interface PopOutRouteParams {
    taskId: string;
    workspaceId?: string;
    cloneBaseUrl?: string;
    sourceSelectionId?: string;
    ownerKey?: string;
}

export function parsePopOutActivityRoute(hash: string, search = ''): PopOutRouteParams | null {
    const cleaned = hash.replace(/^#/, '');
    const parts = cleaned.split('/');
    if (parts[0] !== 'popout' || parts[1] !== 'activity' || !parts[2]) return null;
    const taskId = decodeSegment(parts[2]);
    if (taskId === null) return null;
    const searchParams = new URLSearchParams(search);
    return {
        taskId,
        workspaceId: searchParams.get('workspace') || undefined,
        cloneBaseUrl: searchParams.get('cloneBaseUrl') || undefined,
        sourceSelectionId: searchParams.get('sourceSelectionId') || undefined,
        ...(searchParams.get('ownerKey') ? { ownerKey: searchParams.get('ownerKey')! } : {}),
    };
}

// ── Inner component (uses toast + channel) ─────────────────────────────────────

function PopOutContent({
    taskId,
    workspaceId,
    cloneBaseUrl,
    sourceSelectionId,
    ownerKey,
}: {
    taskId: string;
    workspaceId: string | null;
    cloneBaseUrl?: string;
    sourceSelectionId?: string;
    ownerKey?: string;
}) {
    const { toasts, addToast, removeToast } = useToast();
    useCopyFailureToast(addToast);
    const hasNotifiedRef = useRef(false);
    const owner = useMemo(() => ownerKey && workspaceId && sourceSelectionId
        ? { workspaceId, selectionId: sourceSelectionId, baseUrl: cloneBaseUrl }
        : null, [ownerKey, workspaceId, sourceSelectionId, cloneBaseUrl]);

    // Populate this window's own (otherwise empty) QueueProvider so ChatDetail can resolve the implement-plan run's
    // live status instead of showing 'Unknown'. The popout is a separate OS window with its own React realm, so it
    // never runs App's connect-time bootstrap; fire the same fetch here once on mount.
    const bootstrapQueue = useQueueBootstrap();
    useEffect(() => {
        if (!ownerKey) void bootstrapQueue();
    }, [bootstrapQueue, ownerKey]);

    const handleMessage = useCallback((msg: PopOutMessage) => {
        if (msg.type === 'popout-restore' && msg.taskId === (ownerKey ?? taskId)) {
            window.close();
        }
    }, [taskId, ownerKey]);

    const { postMessage } = usePopOutChannel(handleMessage);

    // Notify parent and register beforeunload on mount
    useEffect(() => {
        if (hasNotifiedRef.current) return;
        hasNotifiedRef.current = true;
        postMessage({ type: 'popout-opened', taskId: ownerKey ?? taskId });

        const handleBeforeUnload = () => {
            postMessage({ type: 'popout-closed', taskId: ownerKey ?? taskId });
        };
        window.addEventListener('beforeunload', handleBeforeUnload);
        return () => window.removeEventListener('beforeunload', handleBeforeUnload);
    }, [taskId, ownerKey, postMessage]);

    useEffect(() => {
        const hostname = getHostname();
        const brand = hostname ? `CoC @ ${hostname}` : 'CoC';
        document.title = tr('layout.chatBrand', { brand });
    }, []);

    return (
        <ToastProvider value={{ addToast, removeToast, toasts }}>
            <WorkspaceOwnerContext.Provider value={owner}>
            <ChatPreferencesProvider workspaceId={workspaceId ?? ''}>
                <div className="flex flex-col h-dvh bg-white dark:bg-[#1e1e1e]" data-testid="popout-shell">
                    <ChatDetail
                        taskId={taskId}
                        workspaceId={workspaceId ?? undefined}
                        sourceBaseUrl={cloneBaseUrl}
                        sourceSelectionId={sourceSelectionId}
                        isPopOut={true}
                    />
                </div>
            </ChatPreferencesProvider>
            </WorkspaceOwnerContext.Provider>
            <ToastContainer toasts={toasts} removeToast={removeToast} />
        </ToastProvider>
    );
}

// ── Shell entry point ──────────────────────────────────────────────────────────

export function PopOutChatShell() {
    const hash = useLocationHash();
    const parsed = parsePopOutActivityRoute(hash, window.location.search);

    // Seed the clone registry before children render so remote chat detail actions
    // use the selected clone's CoC server inside the standalone pop-out window.
    if (parsed?.workspaceId && parsed.cloneBaseUrl) {
        registerCloneBaseUrls([{
            workspaceId: parsed.workspaceId,
            baseUrl: parsed.cloneBaseUrl,
            cloneKey: parsed.sourceSelectionId,
        }]);
    }

    if (!parsed) {
        return (
            <div className="flex items-center justify-center h-dvh text-sm text-[#848484]">
                {tr(hasInvalidHashPath(hash) ? 'layout.invalidLink' : 'layout.invalidPopOutUrl')}
            </div>
        );
    }
    if (parsed.ownerKey && parseRemoteCloneKey(parsed.sourceSelectionId ?? '') && !parsed.cloneBaseUrl) {
        return <div role="status">{tr('layout.theOwningServerIsUnavailable')}</div>;
    }

    return (
        <AppProvider>
            <QueueProvider>
                <ReposProvider>
                    <ThemeProvider>
                        <PopOutContent
                            taskId={parsed.taskId}
                            workspaceId={parsed.workspaceId ?? null}
                            cloneBaseUrl={parsed.cloneBaseUrl}
                            sourceSelectionId={parsed.sourceSelectionId}
                            ownerKey={parsed.ownerKey}
                        />
                    </ThemeProvider>
                </ReposProvider>
            </QueueProvider>
        </AppProvider>
    );
}
