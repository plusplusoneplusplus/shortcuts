/**
 * RemoteCloneEventBridge — extends the page's live updates to every ONLINE
 * remote clone's server (deduped by `baseUrl`):
 *
 * - its change signals (EventService.Watch `changes`): chats (finished-chat
 *   notifications), queue and work items;
 * - its `/ws` socket, which now carries only the browser-control and
 *   dashboard-discovery relays and the remote's connection state. Server-side
 *   loopback WS CORS (AC-02) permits the cross-origin upgrade to
 *   `127.0.0.1:{port}`.
 */
import { useEffect, useRef } from 'react';
import type { CocClient, ProcessWebSocketConnection } from '../../api/coc-client';
import { getCocClientFor } from '../../api/cocClient';
import { useRepos } from '../../contexts/ReposContext';
import { isRemoteWorkspace } from '../../repos/remoteWorkspaceAggregation';
import type { RepoData } from '../../repos/repoGrouping';
import { useApp } from '../../contexts/AppContext';
import { createBrowserSocketRelay } from '../../shared/file-path/browser-control-relay';
import { createDashboardDiscoverySocketRelay } from '../../shared/dashboard-discovery/socket-relay';
import { getRemoteSocketState, setRemoteSocketState } from './remoteConnectionStatus';
import { useQueue } from '../../contexts/QueueContext';
import { useWorkItems } from '../../contexts/WorkItemContext';
import { subscribeQueueChanges } from '../../queue/queueChanges';
import { subscribeWorkItemChanges } from '../work-items/workItemChanges';

/** Distinct baseUrls of currently-online remote clones (one socket per server). */
function onlineRemoteBaseUrls(repos: Pick<RepoData, 'workspace'>[]): string[] {
    const set = new Set<string>();
    for (const repo of repos) {
        const ws = repo.workspace;
        if (isRemoteWorkspace(ws) && ws.remote.connection === 'online' && ws.baseUrl) {
            set.add(ws.baseUrl);
        }
    }
    return Array.from(set).sort();
}

/** Keep a relay socket open to each online remote clone. */
export function useRemoteCloneEvents(browserRoutingRef: string | null = null): void {
    const { repos, remoteGroupWorkspaces } = useRepos();
    const routingRef = useRef(browserRoutingRef);
    routingRef.current = browserRoutingRef;
    const discoveryRelaysRef = useRef(new Map<string, ReturnType<typeof createDashboardDiscoverySocketRelay>>());
    const relaysRef = useRef(new Map<string, ReturnType<typeof createBrowserSocketRelay>>());
    useEffect(() => { for (const relay of relaysRef.current.values()) void relay.update(browserRoutingRef); }, [browserRoutingRef]);

    // Stable key for the online-clone set — reconcile sockets only when it changes.
    const key = onlineRemoteBaseUrls([...repos, ...(remoteGroupWorkspaces ?? []).map(workspace => ({ workspace }))]).join('|');
    const connectionsRef = useRef<Map<string, ProcessWebSocketConnection>>(new Map());

    useEffect(() => {
        const conns = connectionsRef.current;
        const desired = new Set(key ? key.split('|') : []);
        // Drop sockets for clones that went offline or disappeared.
        for (const [baseUrl, conn] of conns) {
            if (!desired.has(baseUrl)) {
                discoveryRelaysRef.current.get(baseUrl)?.dispose();
                discoveryRelaysRef.current.delete(baseUrl);
                relaysRef.current.get(baseUrl)?.dispose();
                relaysRef.current.delete(baseUrl);
                conn.close();
                conns.delete(baseUrl);
                // The server went offline: a link that was up reads as dropped until the registry catches up.
                setRemoteSocketState(baseUrl, getRemoteSocketState(baseUrl) ? 'dropped' : undefined);
            }
        }
        // Open a socket for each newly-online clone, feeding the shared handler.
        for (const baseUrl of desired) {
            if (!conns.has(baseUrl)) {
                const conn = getCocClientFor(baseUrl).events.connect({
                        onOpen: () => {
                            discoveryRelaysRef.current.get(baseUrl)?.onOpen();
                            relaysRef.current.get(baseUrl)?.onOpen();
                            setRemoteSocketState(baseUrl, 'open');
                        },
                        onStatusChange: status => { if (status === 'closed') {
                            discoveryRelaysRef.current.get(baseUrl)?.onClose();
                            relaysRef.current.get(baseUrl)?.onClose();
                            // Only a link that had opened counts as dropped; a first connect still in flight stays unknown.
                            setRemoteSocketState(baseUrl, getRemoteSocketState(baseUrl) ? 'dropped' : undefined);
                        } },
                        onMessage: (msg: any) => {
                            if (discoveryRelaysRef.current.get(baseUrl)?.onMessage(msg)) return;
                            relaysRef.current.get(baseUrl)?.onMessage(msg);
                        },
                    });
                conns.set(baseUrl, conn);
                discoveryRelaysRef.current.set(baseUrl, createDashboardDiscoverySocketRelay(conn, baseUrl));
                const relay = createBrowserSocketRelay(conn, baseUrl);
                relaysRef.current.set(baseUrl, relay);
                void relay.update(routingRef.current);
            }
        }
    }, [key]);


    // Close every remote socket on unmount.
    useEffect(() => {
        const conns = connectionsRef.current;
        return () => {
            for (const relay of discoveryRelaysRef.current.values()) relay.dispose();
            discoveryRelaysRef.current.clear();
            for (const relay of relaysRef.current.values()) relay.dispose();
            relaysRef.current.clear();
            for (const [baseUrl, conn] of conns) {
                conn.close();
                setRemoteSocketState(baseUrl, undefined);
            }
            conns.clear();
        };
    }, []);
}

/**
 * Follow each online remote's change signals: its chats through `followChats`
 * (when given), and its queue and work items into QueueContext and WorkItemContext.
 */
export function useRemoteQueueAndWorkItemChanges(followChats?: (client: CocClient) => () => void): void {
    const { repos, remoteGroupWorkspaces } = useRepos();
    const key = onlineRemoteBaseUrls([...repos, ...(remoteGroupWorkspaces ?? []).map(workspace => ({ workspace }))]).join('|');
    const { dispatch: queueDispatch } = useQueue();
    const { state: workItemState, dispatch: workItemDispatch } = useWorkItems();
    const workItemStateRef = useRef(workItemState);
    workItemStateRef.current = workItemState;
    useEffect(() => {
        const stops = (key ? key.split('|') : []).flatMap(baseUrl => {
            const client = getCocClientFor(baseUrl);
            return [
                ...(followChats ? [followChats(client)] : []),
                subscribeQueueChanges(client, queueDispatch),
                subscribeWorkItemChanges(client, workItemDispatch, workspaceId => [workspaceId],
                    scope => (workItemStateRef.current.workItemsByRepo[scope] ?? []).map(item => item.id)),
            ];
        });
        return () => { for (const stop of stops) stop(); };
    }, [key, queueDispatch, workItemDispatch, followChats]);
}

/** Null-rendering bridge that follows every online remote clone's server. */
export function RemoteCloneEventBridge({ followChats }: { followChats?: (client: CocClient) => () => void }): null {
    const { state } = useApp();
    useRemoteCloneEvents(state.selectedRepoId);
    useRemoteQueueAndWorkItemChanges(followChats);
    return null;
}
