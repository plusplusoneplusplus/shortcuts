/**
 * threadConnection — whether the machine a thread runs on is reachable, so a
 * Threads tab row can stop showing a blue "working" dot for a thread whose
 * remote server is offline (red) or still connecting (yellow).
 *
 * The live state comes from the shared remote connection store (the same one
 * behind RemoteStatusDot); a sandbox link's own `online` flag from its last
 * listing covers servers the registry does not know.
 */

import { getRemoteConnection, useRemoteConnectionVersion, type RemoteConnectionDot } from '../remote-shell/remoteConnectionStatus';

/** The remote server a thread runs on; absent for threads on this computer. */
export interface ThreadHost {
    serverId?: string;
    baseUrl?: string;
    /** False when the last listing found the server offline. */
    online?: boolean;
}

/** A not-connected machine's dot: red when offline, yellow while (re)connecting. */
export type ThreadHostState = Exclude<RemoteConnectionDot, 'connected'>;

/** The host's state, or undefined when it is connected or the thread runs here. */
export function threadHostState(host: ThreadHost | undefined): ThreadHostState | undefined {
    if (!host || (!host.serverId && !host.baseUrl && host.online === undefined)) return undefined;
    // Until the registry knows the server, trust the listing: offline if it said so, else connected.
    const dot = getRemoteConnection(host.serverId, { status: host.online === false ? 'offline' : 'online', baseUrl: host.baseUrl }).dot;
    return dot === 'connected' ? undefined : dot;
}

/** Each item with `hostState` set from the live store; re-renders when any server's state changes. */
export function useThreadHostStates<T extends { host?: ThreadHost; hostState?: ThreadHostState }>(items: T[]): T[] {
    useRemoteConnectionVersion();
    let changed = false;
    const next = items.map(item => {
        const hostState = threadHostState(item.host);
        if (hostState === item.hostState) return item;
        changed = true;
        const copy = { ...item };
        if (hostState) copy.hostState = hostState; else delete copy.hostState;
        return copy;
    });
    return changed ? next : items;
}

/** A running or queued thread on a machine that is offline: its live state is unknown. */
export function isStalledByOfflineHost(item: { state: string; hostState?: ThreadHostState; resolved?: boolean }): boolean {
    return !item.resolved && item.hostState === 'offline' && (item.state === 'working' || item.state === 'queued');
}

export const HOST_STATE_LABELS: Record<ThreadHostState, string> = {
    offline: 'Machine offline',
    connecting: 'Connecting to machine…',
    reconnecting: 'Reconnecting to machine…',
};
