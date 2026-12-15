/**
 * RemoteConnectionPoller — keeps the remote status dots current. Polls the
 * server registry (`servers.list()`, answered from the server's cache, which
 * also kicks background health probes) every POLL_MS and on topology events.
 * Also re-polls when `refreshKey` changes. When a server's status changes it calls `onStatusChanged` so the repo list
 * can refetch (a server that came online gets its live projects and socket).
 */

import { fetchRemoteServers } from '../../utils/serverRegistry';
import { useEffect, useRef } from 'react';
import { getSpaCocClient } from '../../api/cocClient';
import { setRemoteServerStatuses } from './remoteConnectionStatus';
import { backgroundRefreshPaused } from '../../shared/backgroundRefresh';

export const REMOTE_CONNECTION_POLL_MS = 15_000;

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
        const poll = async () => {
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
            })));
            if (changed && !first) onChangedRef.current?.();
            first = false;
        };
        pollRef.current = () => { void poll(); };
        void poll();
        const id = setInterval(() => { if (!backgroundRefreshPaused()) void poll(); }, REMOTE_CONNECTION_POLL_MS);
        const onRemoteConnect = () => { void poll(); };
        window.addEventListener('coc-remote-ws-connect', onRemoteConnect);
        return () => {
            cancelled = true;
            clearInterval(id);
            window.removeEventListener('coc-remote-ws-connect', onRemoteConnect);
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
