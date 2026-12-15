/**
 * What a remote server's section shows when the server does not answer: the
 * state (from the connection status the app already tracks, plus a failed
 * project list read), a plain "Can't reach <server>" note with Try again, and
 * "Reconnecting…" while a try runs. A short outage (under OFFLINE_SETTLE_MS) shows nothing.
 */

import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { useRemoteConnection } from '../remote-shell/remoteConnectionStatus';
import { OFFLINE_SETTLE_MS, useDelayedFlag } from '../remote-shell/useDelayedFlag';
import type { ProjectSection } from './projectsModel';

export interface RemoteSectionState {
    /** The server has not answered for a while: dim its projects and show the note. */
    offline: boolean;
    retrying: boolean;
    retry: () => void;
}

/** Offline state of one server, after the settle delay. */
export function useServerOffline(
    server: { serverId?: string; connection?: ProjectSection['connection']; baseUrl?: string; unreachable?: boolean },
    settleMs = OFFLINE_SETTLE_MS,
): boolean {
    const info = useRemoteConnection(server.serverId, { status: server.connection, baseUrl: server.baseUrl });
    return useDelayedFlag(info.dot === 'offline' || !!server.unreachable, settleMs);
}

export function RemoteSectionBoundary({ section, onRetry, children }: {
    section: ProjectSection;
    onRetry?: () => void | Promise<void>;
    children: (state: RemoteSectionState) => ReactNode;
}) {
    const offline = useServerOffline({ ...section, unreachable: section.remote && !!section.error?.unreachable }) && section.remote;
    const [retrying, setRetrying] = useState(false);
    const mounted = useRef(true);
    useEffect(() => () => { mounted.current = false; }, []);
    const retry = useCallback(() => {
        if (!onRetry || retrying) { return; }
        setRetrying(true);
        void Promise.resolve(onRetry()).catch(() => {}).finally(() => { if (mounted.current) { setRetrying(false); } });
    }, [onRetry, retrying]);
    return <>{children({ offline, retrying, retry })}</>;
}

/** "Can't reach <server>" with Try again, or "Reconnecting…" while a try runs. */
export function ServerOfflineNote({ label, state, className }: { label: string; state: RemoteSectionState; className?: string }) {
    return (
        <div role="alert" data-testid="projects-section-offline"
            className={`flex items-start gap-2 text-[12px] text-[#616161] dark:text-[#a0a0a0] ${className ?? ''}`}>
            <span className="min-w-0 flex-1 break-words">{state.retrying ? 'Reconnecting…' : `Can't reach ${label}`}</span>
            {!state.retrying && (
                <button type="button" onClick={state.retry} data-testid="projects-section-retry"
                    className="shrink-0 rounded px-1.5 text-[#5b4bdb] hover:underline dark:text-[#8577f5]">
                    Try again
                </button>
            )}
        </div>
    );
}
