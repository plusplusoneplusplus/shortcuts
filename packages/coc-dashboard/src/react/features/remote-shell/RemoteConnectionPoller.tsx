/**
 * RemoteConnectionPoller — keeps the remote status dots current. Reads the
 * server registry (`servers.list()`, answered from the server's cache) when
 * the server signals a `servers` change, and on topology events; it polls
 * every POLL_MS only while those signals are not live (the server keeps
 * probing remotes on its own).
 * Also re-polls when `refreshKey` changes. When a server's status changes it calls `onStatusChanged` so the repo list
 * can refetch (a server that came online gets its live projects and socket).
 */

import { fetchRemoteServers } from '../../utils/serverRegistry';
import { useEffect, useRef } from 'react';
import { getSpaCocClient } from '../../api/cocClient';
import { setRemoteServerStatuses } from './remoteConnectionStatus';
import { backgroundRefreshPaused } from '../../shared/backgroundRefresh';
import { serverChangesLive, subscribeServerChanges } from '../../api/serverChanges';

export const REMOTE_CONNECTION_POLL_MS = 15_000;
/** Safety re-read while the server signals server changes. */
export const REMOTE_CONNECTION_SIGNALLED_POLL_MS = 120_000;

export interface RemoteConnectionPollerProps {
    onStatusChanged?: () => void;
    /** Changes whenever the repo list's remote connection tags change; triggers an immediate re-poll. */
    refreshKey?: string;
}

export function RemoteConnectionPoller({ onStatusChanged, refreshKey }: RemoteConnectionPollerProps): null {
    const onChangedRef = useRef(onStatusChanged);
    onChangedRef.current = onStatusChanged;
    const pollRef = useRef<(() => void) | undefined>(undefined);

    useEffect(() => {
        let cancelled = false;
        let first = true;
        let polledAt = 0;
        const poll = async () => {
            polledAt = Date.now();
            let list;
            try {
                list = await fetchRemoteServers();
            } catch {
                return; // Registry unavailable: keep the last snapshot.
            }
            if (cancelled || !Array.isArray(list)) return;
            const changed = setRemoteServerStatuses(list.map(server => ({
                serverId: server.id,
                label: server.label,
                status: server.status ?? 'idle',
                baseUrl: server.effectiveUrl ?? (server.kind === 'url' ? server.url : undefined),
                // A down SSH server has no effectiveUrl, but its tunnel is always served here.
                ...(server.kind === 'ssh' && server.localPort && !server.effectiveUrl ? { tunnelUrl: `http://127.0.0.1:${server.localPort}` } : {}),
                lastChecked: server.lastChecked,
            })));
            if (changed && !first) onChangedRef.current?.();
            first = false;
        };
        pollRef.current = () => { void poll(); };
        void poll();
        const client = getSpaCocClient();
        const unsubscribe = subscribeServerChanges(client, 'servers', () => { void poll(); });
        const id = setInterval(() => {
            if (backgroundRefreshPaused()) return;
            if (serverChangesLive(client) && Date.now() - polledAt < REMOTE_CONNECTION_SIGNALLED_POLL_MS) return;
            void poll();
        }, REMOTE_CONNECTION_POLL_MS);
        return () => {
            cancelled = true;
            unsubscribe();
            clearInterval(id);
            pollRef.current = undefined;
        };
    }, []);

    // The repo list refetched with different connection tags (a topology event):
    // the registry has news too, so read it now rather than at the next tick.
    const firstKeyRef = useRef(true);
    useEffect(() => {
        if (firstKeyRef.current) { firstKeyRef.current = false; return; }
        pollRef.current?.();
    }, [refreshKey]);
    return null;
}
