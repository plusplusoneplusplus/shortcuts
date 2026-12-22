import { setTimeout as delay } from 'node:timers/promises';
import { browserApprovalSite } from '@plusplusoneplusplus/coc-native';
import { BrowserAnnotationTab, BrowserControlQueue, createCdpBrowserControl, showBrowserPins, type BrowserAnnotationTabSink, type BrowserAnnotationView, type BrowserCdpEventListener, type BrowserCdpTransport, type BrowserCommandView } from '../../browser-control';
import type { BrowserAnnotationImage, BrowserAnnotationRect, BrowserPinsCommand, BrowserPinsReport, BrowserStreamInput, BrowserStreamTab } from '@plusplusoneplusplus/coc-shared/coc';
import type { ChromiumProcess } from './chromium-process';
import { browserInputCall } from './tab-input';
import { TabScreencast } from './tab-screencast';

/** The page size until somebody watches the page in a panel of another size. */
const VIEWPORT = { width: 1280, height: 800 };
/** A blinking caret would repaint, and so send, every focused page twice a second. */
const STEADY_CARET = "const sheet = new CSSStyleSheet(); sheet.replaceSync(':root { caret-animation: manual }'); document.adoptedStyleSheets.push(sheet);";

export const LOCAL_PAGES_ONLY = 'This browser runs on the CoC server and opens only pages that machine serves, such as http://localhost:3000';

/** An http(s) page on this machine: `localhost`, `*.localhost` or a loopback address, on any port. */
export function isLocalPage(url: string): boolean {
    return URL.canParse(url) && /^https?:$/.test(new URL(url).protocol) && browserApprovalSite(url) === null;
}

/** The pages a window's tabs may show at the top level: this machine's, plus the sites whose sign-in was shared with it. */
export class PagePolicy {
    readonly sites = new Set<string>();

    allows(url: string): boolean {
        return isLocalPage(url) || url.startsWith('https:') && this.sites.has(browserApprovalSite(url) ?? '');
    }

    refusal(url: string): string {
        const shared = [...this.sites];
        return `${shared.length ? `This window opens only ${shared.join(', ')} and pages the CoC server's machine serves` : LOCAL_PAGES_ONLY}. Blocked: ${url}`;
    }
}

/** Whether back or forward may go there; the tab's own starting page is not somewhere to go back to. */
function isStep(entry: { url: string } | undefined): boolean {
    return !!entry?.url && entry.url !== 'about:blank';
}

/** One page of the server's Chromium. Its top-level document is always one its window's policy allows (or blank). */
export class ServerBrowserTab implements BrowserCommandView, BrowserCdpTransport, BrowserAnnotationView {
    readonly control = createCdpBrowserControl(this);
    readonly queue = new BrowserControlQueue(this.control);
    readonly screencast: TabScreencast;
    /** The panel view this page shows in, when a viewer opened it; other pages go by their own id. */
    view: string;
    private viewport = VIEWPORT;
    private canGoBack = false;
    private canGoForward = false;
    private title = '';
    private url = 'about:blank';
    private loading = false;
    private navigations = 0;
    private blockedUrl?: string;
    private annotation?: BrowserAnnotationTab;
    /** The last picture asked for, done or not. */
    private picture: Promise<unknown> = Promise.resolve();
    private readonly listeners = new Set<BrowserCdpEventListener>();
    /** Sessions of the page's out-of-process frames; other sessions are not this tab's. */
    private readonly frameSessions = new Set<string>();

    constructor(private readonly chromium: ChromiumProcess, readonly id: string, private readonly session: string, private readonly changed: () => void = () => {}, private readonly policy = new PagePolicy()) {
        this.view = id;
        this.screencast = new TabScreencast(this);
    }

    /** Sets up the paused page, then lets it load. */
    async start(): Promise<void> {
        await Promise.all([
            this.cdp('Page.enable'),
            this.cdp('Fetch.enable', { patterns: [{ urlPattern: '*', resourceType: 'Document', requestStage: 'Request' }] }),
            this.cdp('Emulation.setDeviceMetricsOverride', { ...this.viewport, deviceScaleFactor: 1, mobile: false }),
            this.cdp('Page.addScriptToEvaluateOnNewDocument', { source: STEADY_CARET, worldName: 'coc' }),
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
        // A new popup starts on an entry without an address, even just after its page arrived.
        if (url) {
            this.title = title;
            this.url = url;
        }
        this.canGoBack = isStep(entries[currentIndex - 1]);
        this.canGoForward = isStep(entries[currentIndex + 1]);
        return { title: this.title, url: this.url };
    }

    /** What viewers show about the page. */
    state(): BrowserStreamTab {
        const { title, url, loading, canGoBack, canGoForward } = this;
        const { sites } = this.policy;
        return { id: this.view, title, url, loading, canGoBack, canGoForward, ...(sites.size ? { signedIn: [...sites] } : {}) };
    }

    size(): { width: number; height: number } { return this.viewport; }

    async resize(width: number, height: number): Promise<void> {
        const side = (value: number) => Math.min(Math.max(Math.round(value), 100), 4000);
        this.viewport = { width: side(width), height: side(height) };
        await this.cdp('Emulation.setDeviceMetricsOverride', { ...this.viewport, deviceScaleFactor: 1, mobile: false });
    }

    async input(input: BrowserStreamInput): Promise<void> {
        await this.cdp(...browserInputCall(input, this.viewport));
    }

    /** A user is commenting on the page, so nothing else may use it. */
    get commenting(): boolean { return this.annotation !== undefined; }

    /** Enters comment mode after the running command, ending the mode another viewer has open. */
    annotate(sink: BrowserAnnotationTabSink, pick?: boolean): { mode: BrowserAnnotationTab; started: Promise<boolean> } {
        const previous = this.annotation;
        const mode: BrowserAnnotationTab = this.annotation = new BrowserAnnotationTab(this, {
            events: events => sink.events(events),
            ended: (reason, error) => {
                if (this.annotation === mode) this.annotation = undefined;
                sink.ended(reason, error);
            },
        }, undefined, undefined, pick);
        const stopped = previous?.stop().catch(() => {});
        return { mode, started: this.queue.run(async () => { await stopped; return mode.start(); }) };
    }

    async captureAnnotation(rect: BrowserAnnotationRect): Promise<BrowserAnnotationImage> {
        const { cssLayoutViewport } = await this.cdp('Page.getLayoutMetrics') as { cssLayoutViewport: { pageX: number; pageY: number } };
        const data = await this.control.screenshot({ format: 'png', clip: { ...rect, x: rect.x + cssLayoutViewport.pageX, y: rect.y + cssLayoutViewport.pageY, scale: 1 } });
        const header = Buffer.from(data.slice(0, 32), 'base64');
        return { dataUrl: `data:image/png;base64,${data}`, width: header.readUInt32BE(16), height: header.readUInt32BE(20) };
    }

    /** Draws the saved comments' pins. */
    showPins(command: BrowserPinsCommand): Promise<BrowserPinsReport> { return showBrowserPins(this.control, command); }

    /** Looks for a new title or address, and tells viewers. */
    async follow(): Promise<void> {
        const before = JSON.stringify(this.state());
        await this.refresh();
        if (JSON.stringify(this.state()) !== before) this.changed();
    }

    async navigate(url: string): Promise<void> {
        if (!this.policy.allows(url)) throw new Error(this.policy.refusal(url));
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
            if (!isStep(entry)) throw new Error(`No page to go ${action} to`);
            await this.cdp('Page.navigateToHistoryEntry', { entryId: entry.id });
        }
        // The reply arrives before the document changes, and a move within one document never reports loading.
        for (let waited = 0; this.navigations === before && waited < 2000; waited += 25) await delay(25);
    }

    /** Gives a navigation started by the last input time to begin and end, then reports one that was blocked. */
    async waitForControlReady(signal: AbortSignal): Promise<void> {
        await delay(50, undefined, { signal });
        // On a busy machine that is not always enough. The page answers in order, so once it does, whatever the input started has been reported.
        await this.cdp('Runtime.evaluate', { expression: '0' }).catch(() => {}); // fails when a new document replaced the page
        // A redirect outside is only blocked once the first server has answered, which can take any time.
        while (this.loading) await delay(25, undefined, { signal });
        this.throwIfBlocked();
    }

    async cdp(method: string, params: Record<string, unknown> = {}, sessionId?: string): Promise<Record<string, unknown>> {
        // The tab follows its own page events, so shared control code never turns them off.
        if (method === 'Page.disable' && sessionId === undefined) return {};
        const send = () => this.chromium.send(method, params, sessionId ?? this.session);
        if (method !== 'Page.captureScreenshot') return send();
        // Chromium moves the page's view to the clip while it takes a picture, so two at once spoil each other's.
        const picture = this.picture.then(send);
        this.picture = picture.catch(() => {});
        return picture;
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
        else if (main) this.followPage(method, params);
        for (const listener of [...this.listeners]) listener(method, params, main ? undefined : sessionId);
        return true;
    }

    close(reason: Error): void {
        void this.annotation?.stop('unavailable').catch(() => {});
        this.queue.cancel(reason);
        this.screencast.dispose();
        this.listeners.clear();
    }

    private followPage(method: string, params: Record<string, unknown>): void {
        // The top-level frame has the page's own target id.
        const main = params.frameId === this.id;
        switch (method) {
            case 'Fetch.requestPaused': void this.gate(params as { requestId: string; frameId: string; request: { url: string } }); break;
            case 'Page.frameStartedLoading': if (main) { this.loading = true; this.changed(); } break;
            case 'Page.frameStoppedLoading': if (main) { this.loading = false; this.announce(); } break;
            case 'Page.navigatedWithinDocument': if (main) { this.navigations++; this.url = params.url as string; this.announce(); } break;
            case 'Page.frameNavigated': {
                const frame = params.frame as { id: string; url: string; urlFragment?: string };
                if (frame.id === this.id) { this.navigations++; this.url = frame.url + (frame.urlFragment ?? ''); this.announce(); }
                break;
            }
            case 'Page.javascriptDialogOpening':
                // Nobody can answer a native dialog here, and an open one freezes the page.
                void this.cdp('Page.handleJavaScriptDialog', { accept: params.type === 'alert' || params.type === 'beforeunload' }).catch(() => {});
                break;
        }
    }

    /** Every top-level document request, redirects included, must be allowed. */
    private async gate({ requestId, frameId, request }: { requestId: string; frameId: string; request: { url: string } }): Promise<void> {
        const blocked = frameId === this.id && !this.policy.allows(request.url);
        if (blocked) this.blockedUrl = request.url;
        try {
            // Aborting keeps the current page; other failures would replace it with an error page.
            if (blocked) await this.cdp('Fetch.failRequest', { requestId, errorReason: 'Aborted' });
            else await this.cdp('Fetch.continueRequest', { requestId });
        } catch { /* the request is already gone */ }
    }

    /** Reports an event once the details it lacks are read. */
    private announce(): void {
        void this.refresh().then(this.changed, () => {});
    }

    private async history() {
        return await this.cdp('Page.getNavigationHistory') as { currentIndex: number; entries: { id: number; url: string; title: string }[] };
    }

    /** The refusal of the last page that was blocked, once. */
    takeBlocked(): string | undefined {
        const url = this.blockedUrl;
        this.blockedUrl = undefined;
        return url && this.policy.refusal(url);
    }

    private throwIfBlocked(): void {
        const refusal = this.takeBlocked();
        if (refusal) throw new Error(refusal);
    }
}
