/**
 * explorerLiveSync — the File Explorer's live-update channel.
 *
 * One dedicated `/ws` socket per (owning server, workspace), shared by every
 * mounted Explorer for that workspace and closed with the last one. The socket
 * sends `watch-explorer`; the server answers `explorer-watch-status` (whether
 * its native watcher is running) and then pushes `explorer-changed` events
 * naming the directories whose listings changed, plus that workspace's
 * `git-changed` events. A watching socket receives nothing else from the server.
 *
 * Listeners see `{ kind: 'status', live }` whenever liveness changes — a closed
 * socket is `live: false` — and must then fall back to polling. The socket
 * reconnects with backoff while anyone listens; a reconnect that comes back
 * live is reported as a `rescan`, because changes made while disconnected were
 * never seen.
 */

import { getWsPath } from '../../../utils/config';
import { cloneWsUrl } from '../../../api/wsUrl';
import { resolveCloneRoute } from '../../../repos/cloneRegistry';

export type ExplorerLiveEvent =
    | { kind: 'status'; live: boolean }
    | { kind: 'changed'; dirs: string[]; rescan: boolean }
    /** A Git operation ran in the workspace (commit, stage, checkout…): file contents may be unchanged. */
    | { kind: 'git' };

export type ExplorerLiveListener = (event: ExplorerLiveEvent) => void;

interface SocketLike {
    readyState: number;
    send(data: string): void;
    close(): void;
    addEventListener(type: 'open' | 'close' | 'message', listener: (event: { data?: unknown }) => void): void;
}

const RECONNECT_MIN_MS = 1_000;
const RECONNECT_MAX_MS = 30_000;

let createSocket: (url: string) => SocketLike = url => new WebSocket(url) as unknown as SocketLike;

/** Test seam: replace the socket factory; returns a restore function. */
export function setExplorerLiveSocketFactoryForTests(factory: (url: string) => SocketLike): () => void {
    const previous = createSocket;
    createSocket = factory;
    return () => { createSocket = previous; };
}

class Channel {
    readonly listeners = new Set<ExplorerLiveListener>();
    live = false;
    private socket?: SocketLike;
    private reconnectTimer?: ReturnType<typeof setTimeout>;
    private delay = RECONNECT_MIN_MS;
    private everLive = false;
    private closed = false;

    constructor(private readonly url: string, private readonly workspaceId: string, private readonly onEmpty: () => void) {}

    add(listener: ExplorerLiveListener): () => void {
        this.listeners.add(listener);
        if (!this.socket && !this.reconnectTimer) this.connect();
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
        this.reconnectTimer = undefined;
        let socket: SocketLike;
        try {
            socket = createSocket(this.url);
        } catch {
            this.scheduleReconnect();
            return;
        }
        this.socket = socket;
        socket.addEventListener('open', () => {
            if (this.socket !== socket) return;
            socket.send(JSON.stringify({ type: 'watch-explorer', workspaceId: this.workspaceId }));
        });
        socket.addEventListener('message', event => {
            if (this.socket !== socket || typeof event.data !== 'string') return;
            let message: { type?: unknown; workspaceId?: unknown; live?: unknown; dirs?: unknown; rescan?: unknown };
            try {
                message = JSON.parse(event.data);
            } catch {
                return;
            }
            if (message.workspaceId !== this.workspaceId) return;
            if (message.type === 'explorer-watch-status') {
                const live = message.live === true;
                if (live) this.delay = RECONNECT_MIN_MS;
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
        });
        socket.addEventListener('close', () => {
            if (this.socket !== socket) return;
            this.socket = undefined;
            this.setLive(false);
            this.scheduleReconnect();
        });
    }

    private scheduleReconnect(): void {
        if (this.closed || this.listeners.size === 0 || this.reconnectTimer) return;
        this.reconnectTimer = setTimeout(() => this.connect(), this.delay);
        this.delay = Math.min(this.delay * 2, RECONNECT_MAX_MS);
    }

    private close(): void {
        this.closed = true;
        if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
        this.reconnectTimer = undefined;
        const socket = this.socket;
        this.socket = undefined;
        try { socket?.close(); } catch { /* already closed */ }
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
