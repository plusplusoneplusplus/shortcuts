/**
 * explorerLiveSync — the File Explorer's live-update channel.
 *
 * One channel per (owning server, workspace), shared by every mounted Explorer
 * for that workspace. The channel holds an EventService.Watch `files`
 * subscription: the server answers `synced` once its native watcher runs for
 * the repo, then sends `filesChanged` naming the directories whose listings
 * changed. A server that cannot watch the repo ends the subscription, and the
 * channel stays `live: false`. That workspace's Git operations arrive as the
 * server's `git` change signal.
 *
 * Listeners see `{ kind: 'status', live }` whenever liveness changes — a
 * dropped stream is `live: false` — and must then fall back to polling. The
 * channel reconnects with backoff; a reconnect that comes back live is
 * reported as a `rescan`, because changes made while disconnected were never
 * seen.
 */

import type { CocClient } from '../../../api/coc-client';
import { rpcTargetOf } from '../../../api/rpc';
import { watchPageEvents } from '../../../api/pageWatch';
import { changeConcerns, subscribeServerChanges } from '../../../api/serverChanges';
import { getCocClientFor } from '../../../api/cocClient';
import { resolveCloneRoute } from '../../../repos/cloneRegistry';

export type ExplorerLiveEvent =
    | { kind: 'status'; live: boolean }
    | { kind: 'changed'; dirs: string[]; rescan: boolean }
    /** A Git operation ran in the workspace (commit, stage, checkout…): file contents may be unchanged. */
    | { kind: 'git' };

export type ExplorerLiveListener = (event: ExplorerLiveEvent) => void;

/** First reconnect delay; doubles up to {@link RETRY_MAX_MS}. */
export const EXPLORER_LIVE_RETRY_MS = 1_000;
const RETRY_MAX_MS = 30_000;

class Channel {
    readonly listeners = new Set<ExplorerLiveListener>();
    live = false;
    private everLive = false;
    private abort?: AbortController;
    private timer?: ReturnType<typeof setTimeout>;
    private retryMs = EXPLORER_LIVE_RETRY_MS;
    private stopGit?: () => void;
    private closed = false;

    constructor(private readonly client: CocClient, private readonly workspaceId: string, private readonly onEmpty: () => void) {}

    add(listener: ExplorerLiveListener): () => void {
        this.listeners.add(listener);
        if (!this.stopGit) {
            this.stopGit = subscribeServerChanges(this.client, 'git', workspaceIds => {
                if (changeConcerns(workspaceIds, this.workspaceId)) this.emit({ kind: 'git' });
            });
            this.connect();
        }
        return () => {
            this.listeners.delete(listener);
            if (this.listeners.size === 0) this.close();
        };
    }

    private emit(event: ExplorerLiveEvent): void {
        for (const listener of [...this.listeners]) listener(event);
    }

    private setLive(live: boolean): void {
        if (this.live === live) return;
        this.live = live;
        this.emit({ kind: 'status', live });
    }

    private connect(): void {
        if (this.closed) return;
        const abort = new AbortController();
        this.abort = abort;
        void (async () => {
            let unavailable = false;
            try {
                const stream = watchPageEvents(rpcTargetOf(this.client), { case: 'files', value: { repoId: this.workspaceId } }, abort.signal,
                    () => this.setLive(false),
                    () => { if (this.everLive) this.emit({ kind: 'changed', dirs: [], rescan: true }); });
                for await (const res of stream) {
                    if (abort.signal.aborted) return;
                    const event = res.event;
                    if (event.case === 'synced') {
                        this.retryMs = EXPLORER_LIVE_RETRY_MS;
                        const missedChanges = this.everLive && !this.live;
                        this.everLive = true;
                        this.setLive(true);
                        if (missedChanges) this.emit({ kind: 'changed', dirs: [], rescan: true });
                    } else if (event.case === 'filesChanged') {
                        this.emit({ kind: 'changed', dirs: [...event.value.dirs], rescan: event.value.rescan });
                    } else if (event.case === 'ended') {
                        // The server cannot watch this repo (or has no files target): poll instead.
                        unavailable = event.value.code === 'unavailable' || event.value.code === 'unimplemented';
                        break;
                    }
                }
            } catch {
                // Dropped: retry below.
            }
            if (abort.signal.aborted || this.closed) return;
            this.setLive(false);
            if (unavailable) return;
            this.timer = setTimeout(() => this.connect(), this.retryMs);
            this.retryMs = Math.min(this.retryMs * 2, RETRY_MAX_MS);
        })();
    }

    private close(): void {
        this.closed = true;
        clearTimeout(this.timer);
        this.abort?.abort();
        this.stopGit?.();
        this.stopGit = undefined;
        this.onEmpty();
    }
}

const channels = new Map<string, Channel>();

/**
 * Listen for live changes to a workspace's file tree on the server that owns
 * it (`routingRef`, as the explorer API uses it). Returns an unsubscribe
 * function. An owner whose server cannot be resolved never connects and stays
 * `live: false`, so the caller polls (and its polls fail the same way its
 * explicit reads would).
 */
export function subscribeExplorerLive(
    workspaceId: string,
    routingRef: string | null | undefined,
    listener: ExplorerLiveListener,
): () => void {
    const route = resolveCloneRoute(routingRef === undefined ? workspaceId : routingRef);
    if (route.kind === 'unresolved-remote') return () => {};
    const client = getCocClientFor(route.kind === 'remote' ? route.baseUrl : undefined);
    const key = `${rpcTargetOf(client).apiBase}\u0000${workspaceId}`;
    let channel = channels.get(key);
    if (!channel) {
        const created = new Channel(client, workspaceId, () => {
            if (channels.get(key) === created) channels.delete(key);
        });
        channels.set(key, created);
        channel = created;
    }
    const remove = channel.add(listener);
    if (channel.live) listener({ kind: 'status', live: true });
    return remove;
}
