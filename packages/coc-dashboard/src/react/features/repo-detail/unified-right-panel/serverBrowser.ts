/**
 * serverBrowser: the dashboard's side of a server's own browser (`browserControl.serverBrowserEnabled`).
 *
 * A panel view is bound to the chat whose browser it shows, so it stays on that chat while the main pane moves on.
 */

import { BROWSER_STREAM_OFF, type BrowserStreamClientMessage, type BrowserStreamServerMessage, type BrowserStreamTab } from '@plusplusoneplusplus/coc-shared/coc';
import { cloneWsUrl } from '../../../api/wsUrl';
import { resolveCloneRoute, subscribeCloneBaseUrl } from '../../../repos/cloneRegistry';
import { getWsPath } from '../../../utils/config';
import { isLoopbackUrl } from './unifiedBrowserTabs';

export interface ServerBrowserChat {
    workspaceId: string;
    routingRef: string;
    processId: string;
}

export interface ServerBrowserSnapshot {
    connected: boolean;
    /** The server turned its own browser off; a chat that comes on screen while it is on connects again. */
    off: boolean;
    /** Null until the server first answers. */
    tabs: readonly BrowserStreamTab[] | null;
    /** The server lets users comment on its pages. */
    comments: boolean;
}

export interface ServerBrowserWatch {
    tab: string;
    width: number;
    height: number;
    scale: number;
    /** Shows one JPEG; the next arrives after it settles. */
    draw(jpeg: Blob): Promise<void>;
}

type ServerBrowserMessage = Exclude<BrowserStreamServerMessage, { type: 'tabs' }>;

const MAX_RETRY_MS = 15_000;

export class ServerBrowserConnection {
    private snapshot: ServerBrowserSnapshot = { connected: false, off: false, tabs: null, comments: false };
    private readonly listeners = new Set<() => void>();
    private readonly messageListeners = new Set<(message: ServerBrowserMessage) => void>();
    private socket?: WebSocket;
    private retry?: ReturnType<typeof setTimeout>;
    private retryMs = 1000;
    private watching?: ServerBrowserWatch;
    private seq = 0;
    private readonly offRoute: () => void;

    constructor(readonly chat: ServerBrowserChat) {
        this.offRoute = subscribeCloneBaseUrl(chat.routingRef, () => this.connect());
        this.connect();
    }

    getSnapshot = (): ServerBrowserSnapshot => this.snapshot;

    subscribe = (listener: () => void): (() => void) => {
        this.listeners.add(listener);
        return () => { this.listeners.delete(listener); };
    };

    /** Everything the server reports beside the tab list. */
    onMessage(listener: (message: ServerBrowserMessage) => void): () => void {
        this.messageListeners.add(listener);
        return () => { this.messageListeners.delete(listener); };
    }

    /** Sends one message; dropped while disconnected, since late input would surprise. */
    send(message: BrowserStreamClientMessage): void {
        if (this.socket?.readyState === WebSocket.OPEN) this.socket.send(JSON.stringify(message));
    }

    /** Streams one page, replacing the last; a reconnect resumes it. Returns the stop. */
    watch(watch: ServerBrowserWatch): () => void {
        this.watching = watch;
        this.sendWatch();
        return () => {
            if (this.watching !== watch) return;
            this.watching = undefined;
            this.sendWatch();
        };
    }

    dispose(): void {
        this.offRoute();
        clearTimeout(this.retry);
        const { socket } = this;
        this.socket = undefined;
        socket?.close();
    }

    private sendWatch(): void {
        this.seq = (this.seq + 1) % 256;
        const { seq, watching } = this;
        this.send(watching ? { type: 'watch', seq, tab: watching.tab, width: watching.width, height: watching.height, scale: watching.scale } : { type: 'watch', seq, tab: null });
    }

    connect(): void {
        clearTimeout(this.retry);
        const old = this.socket;
        this.socket = undefined;
        old?.close();
        const route = resolveCloneRoute(this.chat.routingRef);
        // The registry calls back once the owning server is reachable again.
        if (route.kind === 'unresolved-remote') { this.update({ connected: false }); return; }
        const query = new URLSearchParams({ workspaceId: this.chat.workspaceId, processId: this.chat.processId });
        const socket = this.socket = new WebSocket(cloneWsUrl(`${getWsPath()}/browser?${query}`, route.kind === 'remote' ? route.baseUrl : undefined));
        socket.binaryType = 'arraybuffer';
        socket.onopen = () => { if (this.watching) this.sendWatch(); };
        socket.onmessage = event => {
            if (this.socket !== socket) return;
            if (event.data instanceof ArrayBuffer) { void this.drawFrame(event.data); return; }
            const message = JSON.parse(event.data as string) as BrowserStreamServerMessage;
            if (message.type === 'tabs') {
                this.retryMs = 1000;
                this.update({ connected: true, off: false, tabs: message.tabs, comments: message.comments === true });
            } else for (const listener of [...this.messageListeners]) listener(message);
        };
        socket.onclose = event => {
            if (this.socket !== socket) return;
            this.socket = undefined;
            const off = event.code === BROWSER_STREAM_OFF;
            this.update({ connected: false, off });
            if (off) return;
            this.retry = setTimeout(() => this.connect(), this.retryMs);
            this.retryMs = Math.min(this.retryMs * 2, MAX_RETRY_MS);
        };
    }

    private async drawFrame(data: ArrayBuffer): Promise<void> {
        const { watching } = this;
        if (!watching || new Uint8Array(data, 0, 1)[0] !== this.seq) return;
        await watching.draw(new Blob([new Uint8Array(data, 1)], { type: 'image/jpeg' })).catch(() => {});
        if (this.watching === watching) this.send({ type: 'drawn' });
    }

    private update(change: Partial<ServerBrowserSnapshot>): void {
        this.snapshot = { ...this.snapshot, ...change };
        for (const listener of [...this.listeners]) listener();
    }
}

const chatKey = (chat: ServerBrowserChat) => JSON.stringify([chat.routingRef, chat.workspaceId, chat.processId]);
const connections = new Map<string, { connection: ServerBrowserConnection; users: number }>();

/** The chat's shared connection, open until every user has released it. */
export function acquireServerBrowser(chat: ServerBrowserChat): { connection: ServerBrowserConnection; release(): void } {
    const key = chatKey(chat);
    let entry = connections.get(key);
    if (!entry) connections.set(key, entry = { connection: new ServerBrowserConnection(chat), users: 0 });
    else if (entry.connection.getSnapshot().off) entry.connection.connect();
    const held = entry;
    held.users++;
    let released = false;
    return {
        connection: held.connection,
        release: () => {
            if (released) return;
            released = true;
            if (--held.users > 0) return;
            connections.delete(key);
            held.connection.dispose();
        },
    };
}

/** Panel view id -> the chat whose browser holds its page. */
const boundChats = new Map<string, ServerBrowserChat>();

export function bindServerBrowserPage(viewId: string, chat: ServerBrowserChat): void { boundChats.set(viewId, chat); }
export function boundServerBrowserChat(viewId: string): ServerBrowserChat | undefined { return boundChats.get(viewId); }

/** The panel tab was closed: close its page too. */
export function closeServerBrowserPage(viewId: string): void {
    const chat = boundChats.get(viewId);
    if (!chat) return;
    boundChats.delete(viewId);
    connections.get(chatKey(chat))?.connection.send({ type: 'close', tab: viewId });
}

/** The chats on screen beside each panel, newest last. `unknown` while the owning server's setting loads. */
interface ShownChat { scope: string; chat: ServerBrowserChat; state: 'unknown' | 'on' }
let shownChats: readonly ShownChat[] = [];
const shownListeners = new Set<() => void>();

export function showServerBrowserChat(shown: ShownChat): () => void {
    shownChats = [...shownChats, shown];
    for (const listener of [...shownListeners]) listener();
    return () => {
        shownChats = shownChats.filter(entry => entry !== shown);
        for (const listener of [...shownListeners]) listener();
    };
}

export function subscribeShownServerBrowserChats(listener: () => void): () => void {
    shownListeners.add(listener);
    return () => { shownListeners.delete(listener); };
}

export function shownServerBrowserChat(scope: string): ShownChat | undefined {
    return shownChats.filter(entry => entry.scope === scope).at(-1);
}

/** Whether a link beside the chat on screen means its server's machine. Links to this dashboard itself do not. */
export function opensInServerBrowser(scope: string, url: string): boolean {
    return isLoopbackUrl(url) && new URL(url).origin !== window.location.origin && shownServerBrowserChat(scope)?.state === 'on';
}
