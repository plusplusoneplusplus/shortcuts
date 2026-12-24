import type * as http from 'node:http';
import type { Duplex } from 'node:stream';
import { WebSocket, WebSocketServer } from 'ws';
import type { ProcessStore } from '@plusplusoneplusplus/forge';
import type { BROWSER_STREAM_OFF, BrowserStreamClientMessage, BrowserStreamServerMessage } from '@plusplusoneplusplus/coc-shared/coc';
import { getServerLogger } from '../logging/server-logger';
import { protectWebSocketMessage } from '../shared/websocket-message';
import { isValidPinsCommand, type BrowserAnnotationTab } from '../../browser-control';
import type { ServerBrowser } from './server-browser';
import { serverBrowserChatKey, signedInWindowKey } from './server-browser-runtime';
import { SignedInWindows, type SignedInWindowLimits } from './signed-in-windows';
import type { ServerBrowserTab } from './server-browser-tab';
import type { FrameViewer } from './tab-screencast';

/** Restated because the server loads no code from coc-shared; the type keeps the two equal. */
const STREAM_OFF: typeof BROWSER_STREAM_OFF = 4003;
const HEARTBEAT_MS = 30_000;
/** Page events come in bursts; viewers get one tab list for each. */
const TABS_DELAY_MS = 30;
/** Pages change their title without any event, so a watched one is asked. */
const TITLE_MS = 1000;
const MAX_SHARED_COOKIES = 500;
const SHARING_OFF = 'Sharing sign-ins is turned off on this server (Admin > Browser)';

interface Viewer {
    socket: WebSocket;
    chat: string;
    /** The signed-in window this viewer shared or resumed; no other viewer learns that it exists. */
    signedIn?: string;
    alive: boolean;
    watching?: { tab: ServerBrowserTab; frames: FrameViewer; titles: ReturnType<typeof setInterval> };
    /** The comment mode this viewer opened. */
    comments?: { requestId: string; mode: BrowserAnnotationTab };
    tabsTimer?: ReturnType<typeof setTimeout>;
}

/**
 * Streams a chat's pages in the server's own browser to dashboards, and plays their mouse and
 * keyboard back. It takes the fixed messages of `BrowserStreamClientMessage`, never raw CDP.
 * Pages outlive their viewers: a dropped connection only stops the frames.
 */
export class BrowserStreamServer {
    private readonly wss = new WebSocketServer({ noServer: true });
    private readonly viewers = new Set<Viewer>();
    private readonly heartbeat: ReturnType<typeof setInterval>;
    private readonly offChange: () => void;
    private readonly signedIn: SignedInWindows;

    constructor(
        private readonly store: Pick<ProcessStore, 'getProcess'>, private readonly browser: ServerBrowser, private readonly enabled: () => boolean,
        private readonly sharing: () => boolean = () => false, limits?: SignedInWindowLimits,
    ) {
        this.signedIn = new SignedInWindows(browser, limits);
        this.offChange = browser.onChange(chat => {
            for (const viewer of this.viewers) if (viewer.chat === chat || viewer.signedIn === chat) this.sendTabsSoon(viewer);
        });
        this.heartbeat = setInterval(() => this.beat(), HEARTBEAT_MS);
        this.heartbeat.unref();
    }

    handleUpgrade(request: http.IncomingMessage, socket: Duplex, head: Buffer): void {
        this.wss.handleUpgrade(request, socket, head, ws => {
            void this.connect(ws, request).catch(err => {
                getServerLogger().error({ err }, 'Browser stream WebSocket connection failed');
                ws.close(1011, 'Internal server error');
            });
        });
    }

    /** Disconnects viewers after the server's own browser was turned off, and ends shared sign-ins once those are off. */
    syncEnabled(): void {
        if (!this.enabled() || !this.sharing()) void this.signedIn.endAll();
        if (!this.enabled()) for (const viewer of this.viewers) viewer.socket.close(STREAM_OFF, 'Server browser is off');
    }

    closeAll(): void {
        clearInterval(this.heartbeat);
        this.offChange();
        for (const viewer of this.viewers) viewer.socket.close(1001, 'Server shutting down');
        this.wss.close();
    }

    private async connect(socket: WebSocket, request: http.IncomingMessage): Promise<void> {
        socket.on('error', error => getServerLogger().warn({ err: error }, 'Browser stream WebSocket error'));
        if (!this.enabled()) { socket.close(STREAM_OFF, 'Server browser is off'); return; }
        const query = new URL(request.url!, 'http://localhost').searchParams;
        const workspaceId = query.get('workspaceId') ?? '';
        const processId = query.get('processId') ?? '';
        // Messages sent right after connecting must not be lost while the chat is looked up.
        const early: string[] = [];
        let viewer: Viewer | undefined;
        socket.on('message', protectWebSocketMessage(socket, data => {
            if (viewer) return this.receive(viewer, String(data));
            else early.push(String(data));
        }));
        const process = await this.store.getProcess(processId, workspaceId).catch(() => undefined);
        if (process?.metadata?.workspaceId !== workspaceId) { socket.close(4001, 'Unknown chat'); return; }
        if (socket.readyState !== WebSocket.OPEN) return;
        const connected: Viewer = viewer = { socket, chat: serverBrowserChatKey(workspaceId, processId), alive: true };
        this.viewers.add(connected);
        socket.on('pong', () => { connected.alive = true; });
        socket.on('close', () => {
            this.viewers.delete(connected);
            this.unwatch(connected);
            this.leaveSignedIn(connected);
            void connected.comments?.mode.stop().catch(() => {});
        });
        this.sendTabs(connected);
        for (const data of early) await this.receive(connected, data);
    }

    private receive(viewer: Viewer, data: string): void | Promise<void> {
        let message: BrowserStreamClientMessage;
        try { message = JSON.parse(data) as BrowserStreamClientMessage; } catch { return; }
        if (typeof message !== 'object' || message === null || Array.isArray(message)) return;
        if (message.type === 'drawn') {
            viewer.watching?.tab.screencast.drawn(viewer.watching.frames);
            return;
        }
        const tab = 'tab' in message ? message.tab : null;
        return this.handle(viewer, message).catch((error: unknown) => {
            getServerLogger().warn({ err: error }, 'Browser stream message failed');
            if (tab !== null && message.type !== 'input' && message.type !== 'watch') {
                this.send(viewer, { type: 'error', tab, message: error instanceof Error ? error.message : String(error) });
            }
        });
    }

    private async handle(viewer: Viewer, message: Exclude<BrowserStreamClientMessage, { type: 'drawn' }>): Promise<void> {
        this.browser.touch();
        if (message.type === 'open') {
            const tab = await this.browser.openTab(viewer.chat, message.tab);
            if (tab.state().url === 'about:blank') await tab.navigate(message.url);
            return;
        }
        if (message.type === 'share') {
            const { key, url, cookies } = message;
            if (!this.sharing()) throw new Error(SHARING_OFF);
            if (typeof key !== 'string' || key.length < 32 || !Array.isArray(cookies) || cookies.length > MAX_SHARED_COOKIES) throw new Error('Invalid sign-in');
            const window = this.joinSignedIn(viewer, key);
            await this.signedIn.share(window, url, cookies);
            // The viewer may have gone while the page opened.
            this.signedIn.watched(window, this.viewed(window));
            this.send(viewer, { type: 'shared', tab: message.tab });
            return;
        }
        if (message.type === 'resume') {
            const window = signedInWindowKey(viewer.chat, message.key);
            if (!this.signedIn.has(window)) return;
            this.joinSignedIn(viewer, message.key);
            this.signedIn.watched(window, true);
            this.sendTabs(viewer);
            return;
        }
        if (message.type === 'stopSharing') {
            if (viewer.signedIn) await this.signedIn.end(viewer.signedIn);
            return;
        }
        // Only coc-server runs apps; the tab list told the viewer so.
        if (message.type === 'app') return;
        if (message.type === 'watch') this.unwatch(viewer);
        const tab = this.tabs(viewer).find(tab => tab.view === message.tab);
        if (!tab) return;
        switch (message.type) {
            case 'watch': {
                const { seq, width, height, scale } = message;
                const prefix = Buffer.from([seq & 0xff]);
                const frames: FrameViewer = {
                    scale: Math.min(Math.max(Number(scale) || 1, 1), 3),
                    send: jpeg => { if (viewer.socket.readyState === WebSocket.OPEN) viewer.socket.send(Buffer.concat([prefix, jpeg])); },
                };
                viewer.watching = { tab, frames, titles: setInterval(() => { void tab.follow().catch(() => {}); }, TITLE_MS) };
                if (width && height) await tab.resize(width, height);
                // Another watch may have replaced this one while the page was resized.
                if (viewer.watching?.frames === frames) await tab.screencast.watch(frames);
                break;
            }
            case 'navigate': await tab.navigate(message.url); break;
            case 'nav': await tab.nav(message.action); break;
            case 'input': await tab.input(message.input); break;
            case 'annotate': await this.annotate(viewer, tab, message); break;
            case 'pins': {
                if (!isValidPinsCommand(message.command)) throw new Error('Invalid page pins');
                const report = await tab.showPins(message.command).catch(() => undefined);
                this.send(viewer, { type: 'pins', tab: message.tab, report });
                break;
            }
            case 'close': await this.browser.closeTab(tab.id); break;
        }
    }

    private async annotate(viewer: Viewer, tab: ServerBrowserTab, message: Extract<BrowserStreamClientMessage, { type: 'annotate' }>): Promise<void> {
        const { requestId } = message;
        const current = viewer.comments?.requestId === requestId ? viewer.comments.mode : undefined;
        if (message.action === 'stop') return current?.stop();
        if (message.action === 'remove') return current?.remove(message.id);
        const answer = (event: Extract<BrowserStreamServerMessage, { type: 'annotation' }>['event']) => this.send(viewer, { type: 'annotation', tab: message.tab, requestId, event });
        await viewer.comments?.mode.stop().catch(() => {});
        const { mode, started } = tab.annotate({
            events: events => answer({ type: 'events', events }),
            ended: (reason, error) => {
                if (viewer.comments?.mode === mode) viewer.comments = undefined;
                answer({ type: 'ended', reason, ...(error === undefined ? {} : { error: error instanceof Error ? error.message : String(error) }) });
            },
        }, message.pick === true);
        viewer.comments = { requestId, mode };
        answer({ type: 'started', active: await started.catch(() => false) });
    }

    private unwatch(viewer: Viewer): void {
        const { watching } = viewer;
        viewer.watching = undefined;
        clearInterval(watching?.titles);
        void watching?.tab.screencast.unwatch(watching.frames).catch(() => {});
    }

    /** The chat's pages, plus those of the viewer's own signed-in window. */
    private tabs({ chat, signedIn }: Viewer): ServerBrowserTab[] {
        return [...this.browser.currentTabs(chat), ...(signedIn ? this.browser.currentTabs(signedIn) : [])];
    }

    private joinSignedIn(viewer: Viewer, secret: string): string {
        const window = signedInWindowKey(viewer.chat, secret);
        if (viewer.signedIn !== window) this.leaveSignedIn(viewer);
        return viewer.signedIn = window;
    }

    private leaveSignedIn(viewer: Viewer): void {
        const window = viewer.signedIn;
        viewer.signedIn = undefined;
        if (window && !this.viewed(window)) this.signedIn.watched(window, false);
    }

    private viewed(window: string): boolean {
        return [...this.viewers].some(viewer => viewer.signedIn === window);
    }

    private sendTabsSoon(viewer: Viewer): void {
        viewer.tabsTimer ??= setTimeout(() => this.sendTabs(viewer), TABS_DELAY_MS);
    }

    private sendTabs(viewer: Viewer): void {
        viewer.tabsTimer = undefined;
        // A page that is still opening has no address yet.
        const tabs = this.tabs(viewer).map(tab => tab.state()).filter(tab => tab.url !== 'about:blank');
        this.send(viewer, { type: 'tabs', tabs, comments: true });
    }

    private send(viewer: Viewer, message: BrowserStreamServerMessage): void {
        if (viewer.socket.readyState === WebSocket.OPEN) viewer.socket.send(JSON.stringify(message));
    }

    private beat(): void {
        for (const viewer of this.viewers) {
            if (!viewer.alive) { viewer.socket.terminate(); continue; }
            viewer.alive = false;
            viewer.socket.ping();
            // A page somebody is looking at is in use, even when nothing on it changes.
            if (viewer.watching) this.browser.touch();
        }
    }
}
