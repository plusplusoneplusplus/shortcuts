/**
 * threadConnection — whether the machine a thread runs on is reachable, so a Threads tab row can stop showing a blue
 * "working" dot for a thread whose remote server is offline (red) or still connecting (yellow).
 *
 * The live state comes from the shared remote connection store (the same one behind RemoteStatusDot); a sandbox
 * link's own `online: false` from its last listing (its host could not be read) marks it offline either way.
 */

import { getRemoteConnection, useRemoteConnectionVersion, type RemoteConnectionDot } from '../remote-shell/remoteConnectionStatus';
import { tr } from '../../../i18n';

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
    // The listing could not read the thread's host: offline, whatever the registry last heard.
    if (host.online === false) return 'offline';
    // Otherwise the registry's live state, falling back to connected until it knows the server.
    const dot = getRemoteConnection(host.serverId, { status: 'online', baseUrl: host.baseUrl }).dot;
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
    return !item.resolved && item.hostState === 'offline' && (item.state === 'working' || item.state === 'queued' || item.state === 'residual');
}

export const HOST_STATE_LABELS: Record<ThreadHostState, string> = {
    offline: tr('projects.machineOffline'),
    connecting: tr('projects.connectingToMachine'),
    reconnecting: tr('projects.reconnectingToMachine'),
};
