/**
 * Server change signals: one EventService.Watch `changes` stream per server,
 * shared by every live view on the page. Views re-read (over RPC) when their
 * topic changes, and again after every (re)connect since changes made while
 * disconnected were never signalled. Lists that also poll fall back to slow
 * polling while the stream is live. The topics are documented on
 * `ChangesRequest` in event.proto.
 */

import { Code, ConnectError } from '@connectrpc/connect';
import { CHANGE_TOPICS, type ChangeTopic } from '@plusplusoneplusplus/coc-api';
import type { CocClient } from './coc-client';
import { rpcTargetOf as targetOf } from './rpc';
import { nextWatchRetryMs, watchPageEvents } from './pageWatch';
import { invalidateRpcReads } from './rpcReadDedupe';

export type { ChangeTopic };

/** One signal: the workspaces and items that changed; empty = unknown, treat as any. */
export interface ServerChange {
    workspaceIds: string[];
    ids: string[];
}

type Listener = (topic: ChangeTopic, change: ServerChange) => void;

/** First reconnect delay; doubles up to the cap in {@link nextWatchRetryMs}. */
export const CHANGES_RETRY_MS = 3_000;

/** Codes an old server ends the subscription with when it has no `changes` target. */
const UNSUPPORTED = new Set(['unimplemented', 'invalid_argument']);

interface Feed {
    listeners: Set<Listener>;
    connectListeners: Set<(reconnect: boolean) => void>;
    live: boolean;
    /** The stream has been listening before: a later `synced` is a reconnect. */
    everSynced?: boolean;
    unsupported: boolean;
    stop?: () => void;
}

const feeds = new Map<string, Feed>();

function run(key: string, client: CocClient, feed: Feed): void {
    let retryMs = CHANGES_RETRY_MS;
    let failures = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let abort: AbortController | undefined;
    let stopped = false;
    feed.stop = () => {
        stopped = true;
        clearTimeout(timer);
        abort?.abort();
        feed.live = false;
    };
    const retry = () => {
        feed.live = false;
        if (stopped || feed.unsupported) return;
        timer = setTimeout(connect, retryMs);
        retryMs = nextWatchRetryMs(retryMs, ++failures);
    };
    const connect = () => {
        if (stopped) return;
        clearTimeout(timer);
        abort?.abort();
        abort = new AbortController();
        const attempt = abort;
        const signal = attempt.signal;
        void (async () => {
            try {
                const stream = watchPageEvents(targetOf(client), { case: 'changes', value: { topics: [] } }, signal,
                    () => { feed.live = false; },
                    () => {
                        feed.live = true;
                        retryMs = CHANGES_RETRY_MS;
                        failures = 0;
                        invalidateRpcReads();
                        for (const listener of [...feed.connectListeners]) listener(true);
                        for (const topic of CHANGE_TOPICS) {
                            for (const listener of [...feed.listeners]) listener(topic, { workspaceIds: [], ids: [] });
                        }
                    });
                for await (const res of stream) {
                    if (stopped || signal.aborted) return;
                    const event = res.event;
                    if (event.case === 'synced') {
                        feed.live = true;
                        retryMs = CHANGES_RETRY_MS;
                        failures = 0;
                        // The first connect follows reads made seconds ago; a reconnect follows unsignalled changes.
                        const reconnect = feed.everSynced === true;
                        if (reconnect) invalidateRpcReads();
                        feed.everSynced = true;
                        for (const listener of [...feed.connectListeners]) listener(reconnect);
                    } else if (event.case === 'changed') {
                        const topic = event.value.topic as ChangeTopic;
                        const change = { workspaceIds: event.value.workspaceIds, ids: event.value.ids };
                        invalidateRpcReads();
                        for (const listener of [...feed.listeners]) listener(topic, change);
                    } else if (event.case === 'ended') {
                        if (UNSUPPORTED.has(event.value.code)) feed.unsupported = true;
                        attempt.abort();
                        break;
                    }
                }
            } catch (error) {
                if (stopped) return;
                if (error instanceof ConnectError && error.code === Code.Unimplemented) feed.unsupported = true;
            } finally {
                attempt.abort();
            }
            if (!stopped && feeds.get(key) === feed) retry();
        })();
    };
    connect();
}

function join(client: CocClient, add: (feed: Feed) => () => void): () => void {
    const key = targetOf(client).apiBase;
    let feed = feeds.get(key);
    if (!feed) {
        feed = { listeners: new Set(), connectListeners: new Set(), live: false, unsupported: false };
        feeds.set(key, feed);
        run(key, client, feed);
    }
    const current = feed;
    const remove = add(current);
    return () => {
        remove();
        // A view that swaps its subscriptions (unsubscribe, then subscribe in the same
        // commit) keeps the stream instead of closing and reopening it.
        queueMicrotask(() => {
            if (current.listeners.size === 0 && current.connectListeners.size === 0 && feeds.get(key) === current) {
                feeds.delete(key);
                current.stop?.();
            }
        });
    };
}

/**
 * Call `listener` when `topic` changes on the client's server, with the
 * workspaces and items that changed (each empty = unknown, treat as any). The
 * first listener opens the server's stream, the last one closes it.
 */
export function subscribeServerChanges(client: CocClient, topic: ChangeTopic, listener: (workspaceIds: string[], ids: string[]) => void): () => void {
    const own: Listener = (changed, change) => { if (changed === topic) listener(change.workspaceIds, change.ids); };
    return join(client, feed => {
        feed.listeners.add(own);
        return () => { feed.listeners.delete(own); };
    });
}

/**
 * Call `listener` each time the client's server stream (re)connects and is
 * listening: changes made while it was down were never signalled, so views
 * re-read then. `reconnect` is false for the stream's first connect, which
 * follows reads made just before. Keeps the stream open like a topic listener.
 */
export function subscribeServerConnected(client: CocClient, listener: (reconnect: boolean) => void): () => void {
    return join(client, feed => {
        feed.connectListeners.add(listener);
        return () => { feed.connectListeners.delete(listener); };
    });
}

/** True while the client's server stream is connected and signalling. */
export function serverChangesLive(client: CocClient): boolean {
    return feeds.get(targetOf(client).apiBase)?.live === true;
}

/** Tests: close every stream. */
export function resetServerChanges(): void {
    for (const feed of feeds.values()) feed.stop?.();
    feeds.clear();
}

/** True when a signal naming `workspaceIds` (empty = any) concerns `workspaceId`. */
export function changeConcerns(workspaceIds: readonly string[], workspaceId: string | null | undefined): boolean {
    return workspaceIds.length === 0 || (!!workspaceId && workspaceIds.includes(workspaceId));
}
