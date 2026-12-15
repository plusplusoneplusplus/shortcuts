/**
 * Server change signals: one EventService.Watch `changes` stream per server,
 * shared by every list on the page. Lists re-read when their topic changes and
 * fall back to slow polling while the stream is live, or to their normal poll
 * when it isn't (disconnected, or a server too old for the `changes` target).
 */

import { Code, ConnectError } from '@connectrpc/connect';
import { EventService } from '@plusplusoneplusplus/coc-api';
import type { CocClient } from './coc-client';
import { rpcTargetOf as targetOf } from './rpc';
import { createRpcClient } from './rpc';

export type ChangeTopic = 'chats' | 'projects' | 'sandboxes' | 'servers';

type Listener = (topic: ChangeTopic, workspaceIds: string[]) => void;

/** First reconnect delay; doubles up to {@link MAX_RETRY_MS}. */
export const CHANGES_RETRY_MS = 3_000;
const MAX_RETRY_MS = 30_000;

/** Codes an old server ends the subscription with when it has no `changes` target. */
const UNSUPPORTED = new Set(['unimplemented', 'invalid_argument']);

interface Feed {
    listeners: Set<Listener>;
    live: boolean;
    unsupported: boolean;
    stop?: () => void;
}

const feeds = new Map<string, Feed>();

function run(key: string, client: CocClient, feed: Feed): void {
    const rpc = createRpcClient(EventService, targetOf(client));
    let retryMs = CHANGES_RETRY_MS;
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
        retryMs = Math.min(retryMs * 2, MAX_RETRY_MS);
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
                const stream = rpc.watch({ subscriptions: [{ id: 'changes', target: { case: 'changes', value: { topics: [] } } }] }, { signal });
                for await (const res of stream) {
                    if (stopped || signal.aborted) return;
                    const event = res.event;
                    if (event.case === 'synced') {
                        feed.live = true;
                        retryMs = CHANGES_RETRY_MS;
                    } else if (event.case === 'changed') {
                        const topic = event.value.topic as ChangeTopic;
                        for (const listener of [...feed.listeners]) listener(topic, event.value.workspaceIds);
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

/**
 * Call `listener` when `topic` changes on the client's server, with the
 * workspaces that changed (empty = unknown, treat as any). The first listener
 * opens the server's stream, the last one closes it.
 */
export function subscribeServerChanges(client: CocClient, topic: ChangeTopic, listener: (workspaceIds: string[]) => void): () => void {
    const key = targetOf(client).apiBase;
    let feed = feeds.get(key);
    if (!feed) {
        feed = { listeners: new Set(), live: false, unsupported: false };
        feeds.set(key, feed);
        run(key, client, feed);
    }
    const own: Listener = (changed, workspaceIds) => { if (changed === topic) listener(workspaceIds); };
    const current = feed;
    current.listeners.add(own);
    return () => {
        current.listeners.delete(own);
        if (current.listeners.size === 0 && feeds.get(key) === current) {
            feeds.delete(key);
            current.stop?.();
        }
    };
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
