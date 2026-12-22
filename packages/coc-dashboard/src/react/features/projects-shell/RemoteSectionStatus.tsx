/**
 * What a remote server's section shows when the server does not answer: the state (from the connection status the app
 * already tracks, plus a failed project list read), a plain "Can't reach <server>" note with Try again, and
 * "Reconnecting…" while a try runs.
 */

import { useCallback, useSyncExternalStore, type ReactNode } from 'react';
import { getRemoteServerEntry, requestRemoteWatchRetry, subscribeRemoteStatus, useRemoteConnection, useRemoteServerEntry, type RemoteServerConnectionEntry } from '../remote-shell/remoteConnectionStatus';
import { OFFLINE_SETTLE_MS, useDelayedFlag } from '../remote-shell/useDelayedFlag';
import type { ProjectSection } from './projectsModel';
import { tr } from '../../../i18n';

interface RemoteRetryState {
    retrying: boolean;
    error?: string;
    lastErrorAtStart?: string;
}

const IDLE_RETRY_STATE: RemoteRetryState = { retrying: false };
const retryStates = new Map<string, RemoteRetryState>();
const retryPromises = new Map<string, Promise<void>>();
const retryListeners = new Set<() => void>();

function emitRetryState(): void {
    for (const listener of [...retryListeners]) listener();
}

function setRetryState(key: string, state: RemoteRetryState): void {
    retryStates.set(key, state);
    emitRetryState();
}

function subscribeRetryState(listener: () => void): () => void {
    retryListeners.add(listener);
    return () => { retryListeners.delete(listener); };
}

subscribeRemoteStatus(() => {
    let changed = false;
    for (const [key, state] of retryStates) {
        if (state.error && getRemoteServerEntry(key)?.status === 'online') {
            retryStates.set(key, state.retrying ? { retrying: true } : IDLE_RETRY_STATE);
            changed = true;
        }
    }
    if (changed) emitRetryState();
});

function retryErrorMessage(error: unknown): string {
    if (error instanceof Error && error.message.trim()) return error.message.trim();
    if (typeof error === 'string' && error.trim()) return error.trim();
    return tr('projects.couldNotReconnectToThisServer');
}

function runSharedRetry(key: string, serverId: string | undefined, operation: () => void | Promise<void>): Promise<void> {
    const active = retryPromises.get(key);
    if (active) return active;

    const lastErrorAtStart = getRemoteServerEntry(serverId)?.lastError;
    setRetryState(key, { retrying: true });
    let result: void | Promise<void>;
    try {
        result = operation();
    } catch (error) {
        result = Promise.reject(error);
    }
    const attempt = Promise.resolve(result).catch(error => {
        if (getRemoteServerEntry(serverId)?.status !== 'online') {
            setRetryState(key, { retrying: true, error: retryErrorMessage(error), lastErrorAtStart });
        }
        throw error;
    }).finally(() => {
        retryPromises.delete(key);
        const state = retryStates.get(key);
        setRetryState(key, state?.error ? { ...state, retrying: false } : IDLE_RETRY_STATE);
    });
    retryPromises.set(key, attempt);
    return attempt;
}

function failureReason(state: RemoteRetryState, server: RemoteServerConnectionEntry | undefined): string | undefined {
    const serverError = server?.status === 'failed' ? server.lastError : undefined;
    if (serverError && (!state.error || serverError !== state.lastErrorAtStart)) return serverError;
    return state.error ?? serverError;
}

function useRemoteRetryState(key: string): RemoteRetryState {
    return useSyncExternalStore(
        subscribeRetryState,
        () => retryStates.get(key) ?? IDLE_RETRY_STATE,
        () => IDLE_RETRY_STATE,
    );
}

function retryKey(serverId: string | undefined, baseUrl: string | undefined, label: string): string {
    return serverId ?? baseUrl ?? label;
}

function shortReason(reason: string): string {
    const oneLine = reason.replace(/\s+/g, ' ').trim();
    return oneLine.length > 120 ? `${oneLine.slice(0, 117)}…` : oneLine;
}

function ServersPageLink() {
    return <a href="#servers" className="shrink-0 underline hover:text-[#616161] dark:hover:text-[#cccccc]">{tr('projects.serversPage')}</a>;
}

export interface RemoteSectionState {
    /** The server has not answered for a while: dim its projects and show the note. */
    offline: boolean;
    retrying: boolean;
    reason?: string;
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
    onRetry?: (serverId?: string) => void | Promise<void>;
    children: (state: RemoteSectionState) => ReactNode;
}) {
    const offline = useServerOffline({ ...section, unreachable: section.remote && !!section.error?.unreachable }) && section.remote;
    const key = retryKey(section.serverId, section.baseUrl, section.label);
    const retryState = useRemoteRetryState(key);
    const server = useRemoteServerEntry(section.serverId);
    const retry = useCallback(() => {
        if (!onRetry) { return; }
        void runSharedRetry(key, section.serverId, () => {
            requestRemoteWatchRetry();
            return onRetry(section.serverId);
        }).catch(() => {});
    }, [key, onRetry, section.serverId]);
    return <>{children({ offline, retrying: retryState.retrying, reason: failureReason(retryState, server), retry })}</>;
}

/** "Can't reach <server>" with Try again, or "Reconnecting…" while a try runs. */
export function ServerOfflineNote({ label, state, className }: { label: string; state: RemoteSectionState; className?: string }) {
    return (
        <div role="alert" data-testid="projects-section-offline"
            className={`flex items-start gap-2 text-[12px] text-[#616161] dark:text-[#a0a0a0] ${className ?? ''}`}>
            <span className="min-w-0 flex-1 break-words [overflow-wrap:anywhere]">
                {state.retrying ? tr('projects.reconnecting') : <>{tr('projects.cantReachLabel', { label })}{state.reason && <>: {shortReason(state.reason)} <ServersPageLink /></>}</>}
            </span>
            {!state.retrying && (
                <button type="button" onClick={state.retry} data-testid="projects-section-retry"
                    className="shrink-0 rounded px-1.5 text-[#5b4bdb] hover:underline dark:text-[#8577f5]">
                    {tr('projects.tryAgain')}
                </button>
            )}
        </div>
    );
}

/** Top of a remote project's page (and the thread open in it): the server is offline and what shows is what was loaded before. */
export function ProjectServerOfflineBanner({ project, onRetry }: {
    project: { serverId?: string; serverLabel?: string; connection?: ProjectSection['connection']; baseUrl?: string };
    onRetry?: (serverId?: string) => void | Promise<void>;
}) {
    const offline = useServerOffline(project);
    const label = project.serverLabel ?? tr('projects.thisServer');
    const key = retryKey(project.serverId, project.baseUrl, label);
    const retryState = useRemoteRetryState(key);
    const server = useRemoteServerEntry(project.serverId);
    const retrying = retryState.retrying;
    if (!project.baseUrl || !offline) { return null; }
    const retry = () => {
        if (!onRetry) { return; }
        void runSharedRetry(key, project.serverId, () => {
            requestRemoteWatchRetry();
            return onRetry(project.serverId);
        }).catch(() => {});
    };
    const reason = failureReason(retryState, server);
    return (
        <div role="alert" data-testid="project-server-offline"
            className="flex flex-none flex-wrap items-center gap-x-3 gap-y-1 border-b border-[#e5e5e5] bg-[#fff8e6] px-3.5 py-1.5 text-[12.5px] text-[#5c4300] dark:border-[#2b2b2b] dark:bg-[#2d2616] dark:text-[#e5c77a]">
            <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">
                {retrying ? tr('projects.reconnecting') : <>{tr('projects.cantReachLabelItIsOffline', { label })}
                    {reason && <> {shortReason(reason)} <ServersPageLink /></>}
                </>}
            </span>
            {onRetry && !retrying && (
                <button type="button" onClick={retry} data-testid="project-server-offline-retry" className="shrink-0 rounded px-1.5 text-[#5b4bdb] underline dark:text-[#8577f5]">{tr('projects.tryAgain')}</button>
            )}
        </div>
    );
}
