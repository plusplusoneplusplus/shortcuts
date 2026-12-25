/**
 * serverBrowser: the dashboard's side of a server's own browser (`browserControl.serverBrowserEnabled`).
 *
 * A panel view is bound to the chat whose browser it shows, so it stays on that chat while the main pane moves on.
 */

import { BROWSER_STREAM_OFF, type BrowserStreamApp, type BrowserStreamAppView, type BrowserStreamClientMessage, type BrowserStreamCookie, type BrowserStreamServerMessage, type BrowserStreamTab } from '@plusplusoneplusplus/coc-shared/coc';
import { cloneWsUrl } from '../../../api/wsUrl';
import { resolveCloneRoute, subscribeCloneBaseUrl } from '../../../repos/cloneRegistry';
import { getWsPath } from '../../../utils/config';
import { getRemoteServers } from '../../../utils/serverRegistry';
import { isLoopbackUrl } from '../../../utils/isLoopbackUrl';
import { randomId } from '../../../utils/randomId';
import { tr } from '../../../../i18n';

export interface ServerBrowserChat {
    workspaceId: string;
    routingRef: string;
    processId: string;
}

export interface ServerBrowserSnapshot {
    connected: boolean;
    /** The first connection closed before the server sent its initial tab list. */
    initialConnectionFailed: boolean;
    /** The server turned its own browser off; a chat that comes on screen while it is on connects again. */
    off: boolean;
    /** Null until the server first answers. */
    tabs: readonly BrowserStreamTab[] | null;
    /** The server lets users comment on its pages. */
    comments: boolean;
    /** The server runs the app a chat works on. */
    apps: boolean;
    /** The chat's app; null until the server knows one. */
    app: BrowserStreamApp | null;
}

export interface ServerBrowserWatch {
    tab: string;
    width: number;
    height: number;
    scale: number;
    /** Shows one JPEG; the next arrives after it settles. */
    draw(jpeg: Blob): Promise<void>;
}

type ServerBrowserMessage = Exclude<BrowserStreamServerMessage, { type: 'tabs' | 'app' }>;

const MAX_RETRY_MS = 15_000;
/** The server may first have to start its browser. */
const SHARE_MS = 60_000;

/**
 * The secret of each chat's signed-in window. Only this page's memory holds it, so another dashboard, or a
 * program on the server, cannot find the window through the stream.
 */
const signInKeys = new Map<string, string>();

export class ServerBrowserConnection {
    private snapshot: ServerBrowserSnapshot = { connected: false, initialConnectionFailed: false, off: false, tabs: null, comments: false, apps: false, app: null };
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

    /** Everything the server reports beside the tab list and the app. */
    onMessage(listener: (message: ServerBrowserMessage) => void): () => void {
        this.messageListeners.add(listener);
        return () => { this.messageListeners.delete(listener); };
    }

    /** Sends one message; dropped while disconnected, since late input would surprise. */
    send(message: BrowserStreamClientMessage): void {
        if (this.socket?.readyState === WebSocket.OPEN) this.socket.send(JSON.stringify(message));
    }

    /** Opens `url` signed in with `cookies`, in a window only this dashboard sees. `viewId` names the request. */
    share(viewId: string, url: string, cookies: BrowserStreamCookie[]): Promise<void> {
        const key = chatKey(this.chat);
        const secret = signInKeys.get(key) ?? randomId();
        signInKeys.set(key, secret);
        return new Promise((resolve, reject) => {
            let waiting = true;
            const settle = (act: () => void) => {
                waiting = false;
                clearTimeout(timer);
                stopListening();
                act();
            };
            const stopListening = this.onMessage(reply => {
                if (!('tab' in reply) || reply.tab !== viewId) return;
                if (reply.type === 'shared') settle(resolve);
                else if (reply.type === 'error') settle(() => reject(new Error(reply.message)));
            });
            const timer = setTimeout(() => settle(() => reject(new Error(tr('repoDetail.theServerDidNotAnswerTry')))), SHARE_MS);
            void this.connected().then(() => waiting && this.send({ type: 'share', key: secret, tab: viewId, url, cookies }));
        });
    }

    /** Closes the chat's signed-in window and forgets its sign-ins. */
    stopSharing(): void {
        signInKeys.delete(chatKey(this.chat));
        this.send({ type: 'stopSharing' });
    }

    private connected(): Promise<void> {
        if (this.snapshot.connected) return Promise.resolve();
        return new Promise(resolve => {
            const stop = this.subscribe(() => { if (this.snapshot.connected) { stop(); resolve(); } });
        });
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
        socket.onopen = () => {
            const key = signInKeys.get(chatKey(this.chat));
            if (key) this.send({ type: 'resume', key });
            if (this.watching) this.sendWatch();
        };
        socket.onmessage = event => {
            if (this.socket !== socket) return;
            if (event.data instanceof ArrayBuffer) { void this.drawFrame(event.data); return; }
            const message = JSON.parse(event.data as string) as BrowserStreamServerMessage;
            if (message.type === 'tabs') {
                this.retryMs = 1000;
                this.update({ connected: true, initialConnectionFailed: false, off: false, tabs: message.tabs, comments: message.comments === true, apps: message.apps === true });
            } else if (message.type === 'app') {
                const { type: _type, ...app } = message;
                this.update({ app });
            } else for (const listener of [...this.messageListeners]) listener(message);
        };
        socket.onclose = event => {
            if (this.socket !== socket) return;
            this.socket = undefined;
            const off = event.code === BROWSER_STREAM_OFF;
            this.update({
                connected: false,
                initialConnectionFailed: off ? false : this.snapshot.initialConnectionFailed || this.snapshot.tabs === null,
                off,
            });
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

/** The panel view of a chat's app; its page answers to the same id on the server. */
export const appViewId = (processId: string): BrowserStreamAppView => `app:${processId}`;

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
interface ShownChat {
    scope: string;
    chat: ServerBrowserChat;
    state: 'unknown' | 'on';
    /** The server accepts shared sign-ins. */
    signIns?: boolean;
    /** The server runs its chats' apps. */
    apps?: boolean;
}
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

/**
 * The name of the server that a chat's shared sign-in goes to. Throws when the connection to it is not
 * private end to end: a Dev Tunnel passes through Microsoft's relay, and plain http can be read on the way.
 */
export async function signInServerName(chat: ServerBrowserChat): Promise<string> {
    const route = resolveCloneRoute(chat.routingRef);
    if (route.kind === 'local') return tr('repoDetail.thisComputersCoCServer');
    if (route.kind === 'unresolved-remote') throw new Error(tr('repoDetail.theChatsServerIsNotConnected'));
    const base = route.baseUrl.replace(/\/+$/, '');
    const server = (await getRemoteServers()).find(({ effectiveUrl }) => effectiveUrl?.replace(/\/+$/, '') === base);
    if (server?.kind === 'ssh' || server?.kind === 'url' && isPrivateAddress(new URL(base))) return server.label;
    throw new Error(tr('repoDetail.signInsCanBeSharedOnly'));
}

function isPrivateAddress({ protocol, hostname, href }: URL): boolean {
    const [a, b] = hostname.split('.').map(Number);
    // Tailscale encrypts traffic to its own 100.64.0.0/10 addresses and *.ts.net names.
    const tailscale = hostname.endsWith('.ts.net') || /^[\d.]+$/.test(hostname) && a === 100 && b >= 64 && b < 128;
    return (protocol === 'https:' && !hostname.endsWith('.devtunnels.ms')) || isLoopbackUrl(href) || tailscale;
}
