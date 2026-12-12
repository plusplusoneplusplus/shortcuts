/**
 * explorerLiveSync — the File Explorer's live-update channel.
 *
 * One channel per (owning server, workspace), shared by every mounted Explorer
 * for that workspace, on that server's shared live-update socket
 * (`realtimeSocket`). The channel holds a `watch-explorer` frame; the server
 * answers `explorer-watch-status` (whether its native watcher is running) and
 * then pushes `explorer-changed` events naming the directories whose listings
 * changed. That workspace's `git-changed` events arrive on the same socket.
 *
 * Listeners see `{ kind: 'status', live }` whenever liveness changes — a
 * dropped socket is `live: false` — and must then fall back to polling. The
 * shared socket reconnects with backoff and re-sends the watch; a reconnect
 * that comes back live is reported as a `rescan`, because changes made while
 * disconnected were never seen.
 */

import { getWsPath } from '../../../utils/config';
import { cloneWsUrl } from '../../../api/wsUrl';
import { subscribeRealtime } from '../../../api/realtimeSocket';
import { resolveCloneRoute } from '../../../repos/cloneRegistry';

export type ExplorerLiveEvent =
    | { kind: 'status'; live: boolean }
    | { kind: 'changed'; dirs: string[]; rescan: boolean }
    /** A Git operation ran in the workspace (commit, stage, checkout…): file contents may be unchanged. */
    | { kind: 'git' };

export type ExplorerLiveListener = (event: ExplorerLiveEvent) => void;

class Channel {
    readonly listeners = new Set<ExplorerLiveListener>();
    live = false;
    private everLive = false;
    private release?: () => void;

    constructor(private readonly url: string, private readonly workspaceId: string, private readonly onEmpty: () => void) {}

    add(listener: ExplorerLiveListener): () => void {
        this.listeners.add(listener);
        this.release ??= subscribeRealtime(this.url, {
            frames: {
                subscribe: JSON.stringify({ type: 'watch-explorer', workspaceId: this.workspaceId }),
                unsubscribe: JSON.stringify({ type: 'unwatch-explorer', workspaceId: this.workspaceId }),
            },
            onMessage: message => this.onMessage(message),
            onStatus: connected => { if (!connected) this.setLive(false); },
        });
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

    private onMessage(raw: unknown): void {
        if (typeof raw !== 'object' || raw === null) return;
        const message = raw as { type?: unknown; workspaceId?: unknown; live?: unknown; dirs?: unknown; rescan?: unknown };
        if (message.workspaceId !== this.workspaceId) return;
        if (message.type === 'explorer-watch-status') {
            const live = message.live === true;
            const missedChanges = live && this.everLive && !this.live;
            if (live) this.everLive = true;
            this.setLive(live);
            if (missedChanges) this.emit({ kind: 'changed', dirs: [], rescan: true });
        } else if (message.type === 'git-changed') {
            this.emit({ kind: 'git' });
        } else if (message.type === 'explorer-changed') {
            const dirs = Array.isArray(message.dirs) ? message.dirs.filter((d): d is string => typeof d === 'string') : [];
            this.emit({ kind: 'changed', dirs, rescan: message.rescan === true });
        }
    }

    private close(): void {
        const release = this.release;
        this.release = undefined;
        release?.();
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
    const url = cloneWsUrl(getWsPath(), route.kind === 'remote' ? route.baseUrl : undefined);
    const key = `${url}\u0000${workspaceId}`;
    let channel = channels.get(key);
    if (!channel) {
        const created = new Channel(url, workspaceId, () => {
            if (channels.get(key) === created) channels.delete(key);
        });
        channels.set(key, created);
        channel = created;
    }
    const remove = channel.add(listener);
    if (channel.live) listener({ kind: 'status', live: true });
    return remove;
}
