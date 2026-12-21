import { setTimeout as delay } from 'node:timers/promises';
import { browserApprovalSite } from '@plusplusoneplusplus/coc-native';
import { BrowserControlQueue, createCdpBrowserControl, type BrowserCdpEventListener, type BrowserCdpTransport, type BrowserCommandView } from '../../browser-control';
import type { ChromiumProcess } from './chromium-process';

const VIEWPORT = { width: 1280, height: 800 };

export const LOCAL_PAGES_ONLY = 'This browser runs on the CoC server and opens only pages that machine serves, such as http://localhost:3000';

/** An http(s) page on this machine: `localhost`, `*.localhost` or a loopback address, on any port. */
export function isLocalPage(url: string): boolean {
    return URL.canParse(url) && /^https?:$/.test(new URL(url).protocol) && browserApprovalSite(url) === null;
}

/** One page of the server's Chromium. Its top-level document is always a local page (or blank). */
export class ServerBrowserTab implements BrowserCommandView, BrowserCdpTransport {
    readonly queue: BrowserControlQueue;
    private title = '';
    private url = 'about:blank';
    private loading = false;
    private navigations = 0;
    private blockedUrl?: string;
    private readonly listeners = new Set<BrowserCdpEventListener>();
    /** Sessions of the page's out-of-process frames; other sessions are not this tab's. */
    private readonly frameSessions = new Set<string>();

    constructor(private readonly chromium: ChromiumProcess, readonly id: string, private readonly session: string) {
        this.queue = new BrowserControlQueue(createCdpBrowserControl(this));
    }

    /** Sets up the paused page, then lets it load. */
    async start(): Promise<void> {
        await Promise.all([
            this.cdp('Page.enable'),
            this.cdp('Fetch.enable', { patterns: [{ urlPattern: '*', resourceType: 'Document', requestStage: 'Request' }] }),
            this.cdp('Emulation.setDeviceMetricsOverride', { ...VIEWPORT, deviceScaleFactor: 1, mobile: false }),
            // Pages behave as focused whether or not anyone is watching.
            this.cdp('Emulation.setFocusEmulationEnabled', { enabled: true }),
            this.cdp('Runtime.runIfWaitingForDebugger'),
        ]);
    }

    snapshot(): { title: string; url: string; loading: boolean } {
        return { title: this.title, url: this.url, loading: this.loading };
    }

    /** Reads the current title and address, which pages change without any event. */
    async refresh(): Promise<{ title: string; url: string }> {
        const { currentIndex, entries } = await this.history();
        const { title, url } = entries[currentIndex];
        this.title = title;
        this.url = url;
        return { title, url };
    }

    async navigate(url: string): Promise<void> {
        if (!isLocalPage(url)) throw new Error(`${LOCAL_PAGES_ONLY}. Blocked: ${url}`);
        this.blockedUrl = undefined;
        const { errorText } = await this.cdp('Page.navigate', { url }) as { errorText?: string };
        this.throwIfBlocked();
        if (errorText) throw new Error(`Could not open ${url}: ${errorText}`);
    }

    async nav(action: 'back' | 'forward' | 'reload'): Promise<void> {
        const before = this.navigations;
        if (action === 'reload') await this.cdp('Page.reload');
        else {
            const history = await this.history();
            const entry = history.entries[history.currentIndex + (action === 'back' ? -1 : 1)];
            // The tab's own starting page is not somewhere to go back to.
            if (!entry || entry.url === 'about:blank') throw new Error(`No page to go ${action} to`);
            await this.cdp('Page.navigateToHistoryEntry', { entryId: entry.id });
        }
        // The reply arrives before the document changes, and a move within one document never reports loading.
        for (let waited = 0; this.navigations === before && waited < 2000; waited += 25) await delay(25);
    }

    /** Gives a navigation started by the last input time to begin, then reports one that was blocked. */
    async waitForControlReady(signal: AbortSignal): Promise<void> {
        await delay(50, undefined, { signal });
        this.throwIfBlocked();
    }

    async cdp(method: string, params: Record<string, unknown> = {}, sessionId?: string): Promise<Record<string, unknown>> {
        // The tab follows its own page events, so shared control code never turns them off.
        if (method === 'Page.disable' && sessionId === undefined) return {};
        return this.chromium.send(method, params, sessionId ?? this.session);
    }

    onCdpEvent(listener: BrowserCdpEventListener): () => void {
        this.listeners.add(listener);
        return () => { this.listeners.delete(listener); };
    }

    /** Handles an event of this page or one of its frames; false when it belongs to neither. */
    receive(method: string, params: Record<string, unknown>, sessionId: string): boolean {
        const main = sessionId === this.session;
        if (!main && !this.frameSessions.has(sessionId)) return false;
        if (method === 'Target.attachedToTarget') this.frameSessions.add(params.sessionId as string);
        else if (method === 'Target.detachedFromTarget') this.frameSessions.delete(params.sessionId as string);
        else if (main) this.follow(method, params);
        for (const listener of [...this.listeners]) listener(method, params, main ? undefined : sessionId);
        return true;
    }

    close(reason: Error): void {
        this.queue.cancel(reason);
        this.listeners.clear();
    }

    private follow(method: string, params: Record<string, unknown>): void {
        // The top-level frame has the page's own target id.
        const main = params.frameId === this.id;
        switch (method) {
            case 'Fetch.requestPaused': void this.gate(params as { requestId: string; frameId: string; request: { url: string } }); break;
            case 'Page.frameStartedLoading': if (main) this.loading = true; break;
            case 'Page.frameStoppedLoading': if (main) this.loading = false; break;
            case 'Page.navigatedWithinDocument': if (main) { this.navigations++; this.url = params.url as string; } break;
            case 'Page.frameNavigated': {
                const frame = params.frame as { id: string; url: string; urlFragment?: string };
                if (frame.id === this.id) { this.navigations++; this.url = frame.url + (frame.urlFragment ?? ''); }
                break;
            }
            case 'Page.javascriptDialogOpening':
                // Nobody can answer a native dialog here, and an open one freezes the page.
                void this.cdp('Page.handleJavaScriptDialog', { accept: params.type === 'alert' || params.type === 'beforeunload' }).catch(() => {});
                break;
        }
    }

    /** Every top-level document request, redirects included, must stay on this machine. */
    private async gate({ requestId, frameId, request }: { requestId: string; frameId: string; request: { url: string } }): Promise<void> {
        const blocked = frameId === this.id && !isLocalPage(request.url);
        if (blocked) this.blockedUrl = request.url;
        try {
            // Aborting keeps the current page; other failures would replace it with an error page.
            if (blocked) await this.cdp('Fetch.failRequest', { requestId, errorReason: 'Aborted' });
            else await this.cdp('Fetch.continueRequest', { requestId });
        } catch { /* the request is already gone */ }
    }

    private async history() {
        return await this.cdp('Page.getNavigationHistory') as { currentIndex: number; entries: { id: number; url: string; title: string }[] };
    }

    private throwIfBlocked(): void {
        const url = this.blockedUrl;
        if (!url) return;
        this.blockedUrl = undefined;
        throw new Error(`${LOCAL_PAGES_ONLY}. Blocked: ${url}`);
    }
}
