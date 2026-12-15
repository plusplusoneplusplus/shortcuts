/**
 * RemoteCloneEventBridge — extends the global `/ws` event subscription to every
 * ONLINE remote clone.
 *
 * The dashboard moves a task RUNNING → COMPLETED in the sidebar from the global
 * `/ws` `process-added`/`process-updated`/`process-removed` lifecycle events
 * (dispatched in App.onMessage). `useWebSocket` only connects that socket to the
 * LOCAL server, so a remote clone's task never receives its lifecycle events and
 * the row stays stuck "running" even though the conversation pane (fed by the
 * per-process SSE, which IS routed per-clone via useChatSSE) shows it completed.
 *
 * This opens one additional global socket per online remote clone (deduped by
 * `baseUrl`) and feeds every message into the SAME `onMessage` handler, so remote
 * tasks update in real time exactly like local ones. Server-side loopback WS CORS
 * (AC-02) already permits the cross-origin upgrade to `127.0.0.1:{port}`.
 */
import { useEffect, useRef } from 'react';
import type { ProcessWebSocketConnection } from '../../api/coc-client';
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

/**
 * Keep a live global event socket open to each online remote clone, routing every
 * message into the shared dashboard `onMessage` handler.
 */
export function useRemoteCloneEvents(onMessage: (msg: any, baseUrl?: string) => void, browserRoutingRef: string | null = null): void {
    const { repos, remoteGroupWorkspaces } = useRepos();
    const routingRef = useRef(browserRoutingRef);
    routingRef.current = browserRoutingRef;
    const discoveryRelaysRef = useRef(new Map<string, ReturnType<typeof createDashboardDiscoverySocketRelay>>());
    const relaysRef = useRef(new Map<string, ReturnType<typeof createBrowserSocketRelay>>());
    useEffect(() => { for (const relay of relaysRef.current.values()) void relay.update(browserRoutingRef); }, [browserRoutingRef]);

    // Ref the handler so a new onMessage identity doesn't churn the sockets.
    const onMessageRef = useRef(onMessage);
    useEffect(() => {
        onMessageRef.current = onMessage;
    }, [onMessage]);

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
                            window.dispatchEvent(new CustomEvent('coc-remote-ws-connect', { detail: { baseUrl } }));
                        },
                        onStatusChange: status => { if (status === 'closed') {
                            discoveryRelaysRef.current.get(baseUrl)?.onClose();
                            relaysRef.current.get(baseUrl)?.onClose();
                            // Only a link that had opened counts as dropped; a first connect still in flight stays unknown.
                            setRemoteSocketState(baseUrl, getRemoteSocketState(baseUrl) ? 'dropped' : undefined);
                        } },
                        onMessage: (msg: any) => {
                            if (discoveryRelaysRef.current.get(baseUrl)?.onMessage(msg)) return;
                            if (relaysRef.current.get(baseUrl)?.onMessage(msg)) return;
                            onMessageRef.current(msg, baseUrl);
                            window.dispatchEvent(new CustomEvent('coc-remote-ws-message', {
                                detail: { message: msg, baseUrl },
                            }));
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

/** Keep QueueContext and WorkItemContext fresh from each online remote's change signals. */
export function useRemoteQueueAndWorkItemChanges(): void {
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
                subscribeQueueChanges(client, queueDispatch),
                subscribeWorkItemChanges(client, workItemDispatch, workspaceId => [workspaceId],
                    scope => (workItemStateRef.current.workItemsByRepo[scope] ?? []).map(item => item.id)),
            ];
        });
        return () => { for (const stop of stops) stop(); };
    }, [key, queueDispatch, workItemDispatch]);
}

/** Null-rendering bridge that wires remote-clone events into `onMessage`. */
export function RemoteCloneEventBridge({ onMessage }: { onMessage: (msg: any, baseUrl?: string) => void }): null {
    const { state } = useApp();
    useRemoteCloneEvents(onMessage, state.selectedRepoId);
    useRemoteQueueAndWorkItemChanges();
    return null;
}
