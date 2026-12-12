/**
 * realtimeSocket — one shared, reconnecting `/ws` socket per server URL for
 * the dashboard's live-update listeners (comment threads, comment counts,
 * review comments, Explorer live sync).
 *
 * Listeners subscribe with an optional frame pair. The subscribe frame is
 * ref-counted per socket: it is sent when its first listener joins (and again
 * after every reconnect), and the unsubscribe frame when its last listener
 * leaves. The socket closes with its last listener and reconnects with backoff
 * while anyone listens. `onStatus` reports connected/disconnected so a
 * listener can fall back to polling or rescan after a gap.
 *
 * The main process-event connection (`useWebSocket`) is separate: it filters
 * the server's broadcasts by workspace, while this socket takes them all and
 * each listener matches what it needs.
 */

export interface RealtimeFrames {
    /** Sent on (re)connect while at least one listener holds it. */
    subscribe: string;
    /** Sent when the last listener holding `subscribe` leaves. */
    unsubscribe?: string;
}

export interface RealtimeListener {
    frames?: RealtimeFrames;
    /** Every JSON message from the server; non-JSON frames are dropped. */
    onMessage(message: unknown): void;
    /** `true` after each (re)connect once frames are sent, `false` each time the socket drops or fails to open. */
    onStatus?(connected: boolean): void;
}

interface SocketLike {
    readyState: number;
    send(data: string): void;
    close(): void;
    addEventListener(type: 'open' | 'close' | 'message', listener: (event: { data?: unknown }) => void): void;
}

const OPEN = 1;
const RECONNECT_MIN_MS = 1_000;
const RECONNECT_MAX_MS = 30_000;

let createSocket: (url: string) => SocketLike = url => new WebSocket(url) as unknown as SocketLike;

/** Test seam: replace the socket factory; returns a restore function. */
export function setRealtimeSocketFactoryForTests(factory: (url: string) => SocketLike): () => void {
    const previous = createSocket;
    createSocket = factory;
    return () => { createSocket = previous; };
}

class SharedSocket {
    private readonly listeners = new Set<RealtimeListener>();
    /** Subscribe frame → how many listeners hold it. */
    private readonly frameCounts = new Map<string, number>();
    private socket?: SocketLike;
    private reconnectTimer?: ReturnType<typeof setTimeout>;
    private delay = RECONNECT_MIN_MS;
    connected = false;

    constructor(private readonly url: string, private readonly onEmpty: () => void) {}

    add(listener: RealtimeListener): () => void {
        this.listeners.add(listener);
        const frames = listener.frames;
        if (frames) {
            const count = this.frameCounts.get(frames.subscribe) ?? 0;
            this.frameCounts.set(frames.subscribe, count + 1);
            if (count === 0 && this.connected) this.send(frames.subscribe);
        }
        if (!this.socket && !this.reconnectTimer) this.connect();
        let removed = false;
        return () => {
            if (removed) return;
            removed = true;
            this.listeners.delete(listener);
            if (frames) {
                const count = (this.frameCounts.get(frames.subscribe) ?? 1) - 1;
                if (count > 0) {
                    this.frameCounts.set(frames.subscribe, count);
                } else {
                    this.frameCounts.delete(frames.subscribe);
                    if (frames.unsubscribe && this.listeners.size > 0) this.send(frames.unsubscribe);
                }
            }
            if (this.listeners.size === 0) this.close();
        };
    }

    private send(frame: string): void {
        const socket = this.socket;
        if (!socket || socket.readyState !== OPEN) return;
        try { socket.send(frame); } catch { /* the close handler reconnects */ }
    }

    private setConnected(connected: boolean): void {
        this.connected = connected;
        for (const listener of [...this.listeners]) listener.onStatus?.(connected);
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
            this.delay = RECONNECT_MIN_MS;
            for (const frame of this.frameCounts.keys()) this.send(frame);
            this.setConnected(true);
        });
        socket.addEventListener('message', event => {
            if (this.socket !== socket || typeof event.data !== 'string') return;
            let message: unknown;
            try {
                message = JSON.parse(event.data);
            } catch {
                return; // Other peers may send non-JSON frames.
            }
            for (const listener of [...this.listeners]) listener.onMessage(message);
        });
        socket.addEventListener('close', () => {
            if (this.socket !== socket) return;
            this.socket = undefined;
            this.setConnected(false);
            this.scheduleReconnect();
        });
    }

    private scheduleReconnect(): void {
        if (this.listeners.size === 0 || this.reconnectTimer) return;
        this.reconnectTimer = setTimeout(() => this.connect(), this.delay);
        this.delay = Math.min(this.delay * 2, RECONNECT_MAX_MS);
    }

    private close(): void {
        if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
        this.reconnectTimer = undefined;
        const socket = this.socket;
        this.socket = undefined;
        this.connected = false;
        try { socket?.close(); } catch { /* already closed */ }
        this.onEmpty();
    }
}

const sockets = new Map<string, SharedSocket>();

/** Listen on the shared socket for `url`; returns the unsubscribe function. */
export function subscribeRealtime(url: string, listener: RealtimeListener): () => void {
    let shared = sockets.get(url);
    if (!shared) {
        const created = new SharedSocket(url, () => {
            if (sockets.get(url) === created) sockets.delete(url);
        });
        sockets.set(url, created);
        shared = created;
    }
    const remove = shared.add(listener);
    if (shared.connected) listener.onStatus?.(true);
    return remove;
}
