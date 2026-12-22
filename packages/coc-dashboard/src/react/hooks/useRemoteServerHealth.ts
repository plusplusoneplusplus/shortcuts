import { useState, useEffect, useRef, useCallback, useMemo } from 'react';
import { getServerHealth, type RemoteServer, type RemoteServerHealth, type ServerRegistryOwner } from '../utils/serverRegistry';
import { startLiveRead } from '../api/liveRead';
import { getRemoteServerEntry } from '../features/remote-shell/remoteConnectionStatus';
import { tr } from '../../i18n';

const POLL_INTERVAL_MS = 30_000;

export interface ServerHealthState extends Omit<RemoteServerHealth, 'serverId' | 'kind' | 'lastChecked' | 'status'> {
    /** Unset until the first check answers. */
    lastChecked?: number;
    server: RemoteServer;
    kind: RemoteServer['kind'];
    status: RemoteServerHealth['status'] | 'idle' | 'connecting';
}

export interface UseRemoteServerHealthResult {
    /** Latest health snapshot, one entry per server. */
    healthStates: ServerHealthState[];
    /**
     * Re-poll one server (or every server when no id is given), without waiting for the next interval.
     */
    refetch: (serverId?: string) => void;
}

function initialState(server: RemoteServer, owner?: ServerRegistryOwner): ServerHealthState {
    // The global connection store belongs to the page-origin registry, not a remote Admin target.
    const known = owner ? undefined : getRemoteServerEntry(server.id);
    const status = known?.status ?? server.status;
    return {
        server, kind: server.kind,
        status: status === 'failed' ? 'offline' : status ?? 'checking',
        effectiveUrl: known?.baseUrl ?? server.effectiveUrl,
        lastChecked: known?.lastChecked ?? server.lastChecked,
        error: status === 'offline' || status === 'failed' ? known?.lastError ?? server.lastError : undefined,
        localPort: server.localPort,
        publicUrl: server.publicUrl,
    };
}

async function checkServer(server: RemoteServer, owner: ServerRegistryOwner | undefined): Promise<ServerHealthState> {
    try {
        const body = await getServerHealth(server, owner);
        return {
            server,
            kind: server.kind,
            status: body.status,
            effectiveUrl: body.effectiveUrl,
            version: body.version,
            commit: body.commit,
            serverName: body.serverName,
            uptime: body.uptime,
            processCount: body.processCount,
            tunnelId: body.tunnelId,
            localPort: body.localPort,
            publicUrl: body.publicUrl,
            lastChecked: body.lastChecked,
            error: body.error,
        };
    } catch (e) {
        return {
            server,
            kind: server.kind,
            status: 'offline',
            lastChecked: Date.now(),
            error: e instanceof Error ? e.message : tr('common.unknownError'),
        };
    }
}

/** `owner` is the server whose registry lists `servers`; defaults to the page origin. */
export function useRemoteServerHealth(servers: RemoteServer[], owner?: ServerRegistryOwner): UseRemoteServerHealthResult {
    const [snapshot, setSnapshot] = useState<{ owner: ServerRegistryOwner | undefined; states: ServerHealthState[] }>(
        () => ({ owner, states: servers.map(server => initialState(server, owner)) }),
    );
    const refreshRef = useRef(new Map<string, () => void>());
    const stateFor = useMemo(() => {
        const initial = new WeakMap<RemoteServer, ServerHealthState>();
        const updated = new WeakMap<RemoteServer, WeakMap<ServerHealthState, ServerHealthState>>();
        return (server: RemoteServer, previous: ServerHealthState | undefined): ServerHealthState => {
            if (!previous) {
                let state = initial.get(server);
                if (!state) { state = initialState(server, owner); initial.set(server, state); }
                return state;
            }
            if (previous.server === server) { return previous; }
            let byResult = updated.get(server);
            if (!byResult) { byResult = new WeakMap(); updated.set(server, byResult); }
            let state = byResult.get(previous);
            if (!state) { state = { ...previous, server }; byResult.set(previous, state); }
            return state;
        };
    }, [owner]);
    const healthStates = useMemo(() => servers.map(server => {
        const previous = snapshot.owner === owner
            ? snapshot.states.find(state => state.server.id === server.id && state.server.updatedAt === server.updatedAt && state.kind === server.kind)
            : undefined;
        return stateFor(server, previous);
    }), [servers, owner, snapshot, stateFor]);

    useEffect(() => {
        let cancelled = false;
        const refreshers = new Map<string, () => void>();
        const lives = servers.map(server => {
            let generation = 0;
            const live = startLiveRead({
                everyMs: POLL_INTERVAL_MS,
                inAdmin: true,
                read: async () => {
                    const started = generation;
                    const result = await checkServer(server, owner);
                    if (cancelled || started !== generation) { return; }
                    setSnapshot(previous => {
                        const states = previous.owner === owner ? previous.states : [];
                        return { owner, states: [...states.filter(state => state.server.id !== server.id), result] };
                    });
                },
            });
            refreshers.set(server.id, () => { generation++; live.refresh(); });
            return live;
        });
        refreshRef.current = refreshers;
        return () => {
            cancelled = true;
            lives.forEach(live => live.stop());
            refreshRef.current = new Map();
        };
    }, [servers, owner]);

    const refetch = useCallback((serverId?: string) => {
        if (serverId) { refreshRef.current.get(serverId)?.(); }
        else { refreshRef.current.forEach(refresh => refresh()); }
    }, []);

    return { healthStates, refetch };
}
