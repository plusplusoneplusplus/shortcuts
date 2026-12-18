import { useEffect, useRef } from 'react';
import type { CocClient } from '../api/coc-client';
import { subscribeServerChanges, subscribeServerConnected, type ChangeTopic } from '../api/serverChanges';
import { rpcTargetOf } from '../api/rpc';

/**
 * Listen to `topics` on the client's server `changes` stream (see
 * `serverChanges`). `client: null` turns the listener off. `onChange` gets the
 * topic with the workspaces and items that changed (empty = any); `onConnect`
 * runs on every (re)connect, when changes may have been missed.
 */
export function useServerChanges(
    client: CocClient | null | undefined,
    topics: ChangeTopic | readonly ChangeTopic[],
    onChange: (workspaceIds: string[], ids: string[], topic: ChangeTopic) => void,
    onConnect?: () => void,
): void {
    const onChangeRef = useRef(onChange);
    onChangeRef.current = onChange;
    const onConnectRef = useRef(onConnect);
    onConnectRef.current = onConnect;
    const key = (Array.isArray(topics) ? topics : [topics]).join(',');
    // Keyed by server, so a client object rebuilt per render keeps its stream.
    const server = client ? rpcTargetOf(client).apiBase : null;
    const clientRef = useRef(client);
    clientRef.current = client;
    useEffect(() => {
        const current = clientRef.current;
        if (!current || server === null) return;
        const stops = key.split(',').map(topic => subscribeServerChanges(current, topic as ChangeTopic,
            (workspaceIds, ids) => onChangeRef.current(workspaceIds, ids, topic as ChangeTopic)));
        stops.push(subscribeServerConnected(current, () => onConnectRef.current?.()));
        return () => { for (const stop of stops) stop(); };
    }, [server, key]);
}
