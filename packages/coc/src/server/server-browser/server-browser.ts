import { ChromiumProcess } from './chromium-process';
import { findChromium } from './chromium-executable';
import { browserApprovalSite } from '@plusplusoneplusplus/coc-native';
import type { BrowserStreamCookie } from '@plusplusoneplusplus/coc-shared/coc';
import { PagePolicy, ServerBrowserTab } from './server-browser-tab';

export const MAX_TABS_PER_CHAT = 10;
const IDLE_STOP_MS = 15 * 60_000;
/** The longest that stopping waits for the cleanup, which can take over half a minute on a busy Windows machine. */
const CLEANUP_WAIT_MS = 5000;

interface Chat {
    key: string;
    /** Chromium's isolated cookie and storage context for the chat. */
    context: string;
    policy: PagePolicy;
    tabs: Map<string, ServerBrowserTab>;
}

export interface ServerBrowserOptions {
    executable?: () => string;
    args?: readonly string[];
    idleStopMs?: number;
}

/** Without a `domain`, Chromium keeps a cookie to the exact host, as `__Host-` cookies require. */
function cookieParam({ name, value, domain, path, secure, httpOnly, sameSite, expires }: BrowserStreamCookie) {
    return {
        name, value, path, secure, httpOnly, sameSite, expires,
        url: `https://${domain.replace(/^\./, '')}${path}`,
        ...(domain.startsWith('.') ? { domain } : {}),
    };
}

/**
 * The server's own headless Chromium. It starts with the first tab, keeps each chat in its own
 * browser context, and stops with all tabs after it has been idle.
 */
export class ServerBrowser {
    private process?: Promise<ChromiumProcess>;
    private chromium?: ChromiumProcess;
    private readonly chats = new Map<string, Promise<Chat>>();
    private readonly contexts = new Map<string, Chat>();
    private readonly starting = new Map<string, Promise<ServerBrowserTab>>();
    private readonly listeners = new Set<(chat: string) => void>();
    private idle?: ReturnType<typeof setTimeout>;
    /** Work in progress, during which the browser is never idle. */
    private uses = 0;
    /** Settles once the browser being stopped is out of use; its cleanup goes on after that. */
    private stopping?: Promise<{ cleaned: Promise<void> } | undefined>;

    constructor(private readonly options: ServerBrowserOptions = {}) {}

    get running(): boolean { return this.chromium !== undefined; }

    /** Tabs of a chat, oldest first. Never starts the browser. */
    async tabs(chat: string): Promise<ServerBrowserTab[]> {
        this.touch();
        await this.stopping;
        return [...(await this.chats.get(chat))?.tabs.values() ?? []];
    }

    /** Tabs of a chat right now, without counting as use. */
    currentTabs(chat: string): ServerBrowserTab[] {
        return [...[...this.contexts.values()].find(({ key }) => key === chat)?.tabs.values() ?? []];
    }

    /** Calls back with the chat whose tabs opened, closed or changed. */
    onChange(listener: (chat: string) => void): () => void {
        this.listeners.add(listener);
        return () => { this.listeners.delete(listener); };
    }

    /** Opens a tab, or returns the one that already shows in the panel view `view`. */
    openTab(chatKey: string, view?: string): Promise<ServerBrowserTab> {
        return this.use(() => this.createTab(chatKey, view));
    }

    private async createTab(chatKey: string, view?: string): Promise<ServerBrowserTab> {
        await this.stopping;
        const existing = view && this.currentTabs(chatKey).find(tab => tab.view === view);
        if (existing) return existing;
        const process = await (this.process ?? this.start());
        const chat = await this.chat(process, chatKey);
        if (chat.tabs.size >= MAX_TABS_PER_CHAT) throw new Error(`This chat already has ${MAX_TABS_PER_CHAT} browser tabs; open the page in an existing tab`);
        const { targetId } = await process.send('Target.createTarget', { url: 'about:blank', browserContextId: chat.context }) as { targetId: string };
        const tab = await this.starting.get(targetId);
        if (!tab) throw new Error('Browser tab closed while opening');
        if (view) tab.view = view;
        return tab;
    }

    /** Opens `url` in the window `chatKey` with these cookies of its site, and lets that window's tabs visit the site. */
    async openSignedIn(chatKey: string, url: string, cookies: readonly BrowserStreamCookie[]): Promise<void> {
        const site = URL.canParse(url) && url.startsWith('https:') ? browserApprovalSite(url) : null;
        if (!site) throw new Error('Only an https site can share its sign-in');
        const own = cookies.filter(({ domain }) => browserApprovalSite(`https://${domain.replace(/^\./, '')}/`) === site);
        if (!own.length) throw new Error(`There is no sign-in for ${site} to share`);
        await this.use(() => this.signIn(chatKey, url, site, own));
    }

    private async signIn(chatKey: string, url: string, site: string, own: readonly BrowserStreamCookie[]): Promise<void> {
        await this.stopping;
        const process = await (this.process ?? this.start());
        const chat = await this.chat(process, chatKey);
        // One at a time, since one cookie that Chromium refuses fails its whole batch.
        const stored = await Promise.allSettled(own.map(cookie => process.send('Storage.setCookies', { cookies: [cookieParam(cookie)], browserContextId: chat.context })));
        // Chromium's own errors could quote a cookie.
        if (!stored.some(({ status }) => status === 'fulfilled')) throw new Error(`The browser did not accept the sign-in for ${site}`);
        chat.policy.sites.add(site);
        const tab = await this.openTab(chatKey);
        await tab.navigate(url);
    }

    async closeTab(id: string): Promise<void> {
        await this.chromium?.send('Target.closeTarget', { targetId: id });
    }

    /** Closes a chat's tabs and forgets everything its pages stored. */
    async closeChat(chatKey: string): Promise<void> {
        const chat = await this.chats.get(chatKey)?.catch(() => undefined);
        if (!chat) return;
        this.chats.delete(chatKey);
        await this.chromium?.send('Target.disposeBrowserContext', { browserContextId: chat.context });
        this.contexts.delete(chat.context);
        this.notify(chatKey);
    }

    /** Ends Chromium, and gives it a moment to clean up. Whoever needs a browser meanwhile gets a new one. */
    async stop(): Promise<void> {
        clearTimeout(this.idle);
        const stopped = await (this.stopping ??= (async () => {
            const process = await this.process?.catch(() => undefined);
            this.stopping = undefined;
            return process && { cleaned: process.stop() };
        })());
        if (!stopped) return;
        let timer: ReturnType<typeof setTimeout>;
        await Promise.race([stopped.cleaned, new Promise(resolve => { timer = setTimeout(resolve, CLEANUP_WAIT_MS); })]);
        clearTimeout(timer!);
    }

    /** Runs `work` with the idle countdown held until it ends, however long it takes. */
    async use<T>(work: () => Promise<T>): Promise<T> {
        this.uses++;
        clearTimeout(this.idle);
        try { return await work(); } finally {
            this.uses--;
            this.touch();
        }
    }

    /** Restarts the idle countdown. */
    touch(): void {
        clearTimeout(this.idle);
        if (this.uses) return;
        this.idle = setTimeout(() => { void this.stop(); }, this.options.idleStopMs ?? IDLE_STOP_MS);
        this.idle.unref();
    }

    private start(): Promise<ChromiumProcess> {
        const process = (async () => {
            const chromium = this.chromium = await ChromiumProcess.start({
                executable: (this.options.executable ?? findChromium)(), args: this.options.args,
                onEvent: (method, params, session) => this.receive(method, params, session),
                onExit: error => this.reset(error),
            });
            // Reports closed and crashed tabs.
            await chromium.send('Target.setDiscoverTargets', { discover: true, filter: [{ type: 'page' }] });
            // Pages, popups included, wait for their tab to be set up before they load anything.
            await chromium.send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: true, flatten: true, filter: [{ type: 'page' }] });
            return chromium;
        })();
        this.process = process;
        process.catch(() => { if (this.process === process) this.process = undefined; });
        return process;
    }

    private chat(process: ChromiumProcess, key: string): Promise<Chat> {
        let chat = this.chats.get(key);
        if (!chat) {
            chat = (async () => {
                const { browserContextId } = await process.send('Target.createBrowserContext', { disposeOnDetach: true }) as { browserContextId: string };
                await process.send('Browser.setDownloadBehavior', { behavior: 'deny', browserContextId });
                const created: Chat = { key, context: browserContextId, policy: new PagePolicy(), tabs: new Map() };
                this.contexts.set(browserContextId, created);
                return created;
            })();
            this.chats.set(key, chat);
            chat.catch(() => { if (this.chats.get(key) === chat) this.chats.delete(key); });
        }
        return chat;
    }

    private receive(method: string, params: Record<string, unknown>, sessionId?: string): void {
        if (sessionId) {
            for (const chat of this.contexts.values()) for (const tab of chat.tabs.values()) if (tab.receive(method, params, sessionId)) return;
            return;
        }
        const info = params.targetInfo as { targetId: string; type: string; browserContextId?: string } | undefined;
        if (method === 'Target.attachedToTarget' && info?.type === 'page') this.attach(info, params.sessionId as string);
        else if (method === 'Target.targetDestroyed') this.remove(params.targetId as string, 'Browser tab was closed');
        else if (method === 'Target.targetCrashed') {
            this.remove(params.targetId as string, 'Browser page crashed');
            void this.closeTab(params.targetId as string).catch(() => {});
        }
    }

    private attach(info: { targetId: string; browserContextId?: string }, sessionId: string): void {
        const chat = info.browserContextId ? this.contexts.get(info.browserContextId) : undefined;
        if (!chat || chat.tabs.size >= MAX_TABS_PER_CHAT) { void this.closeTab(info.targetId).catch(() => {}); return; }
        const tab = new ServerBrowserTab(this.chromium!, info.targetId, sessionId, () => this.notify(chat.key), chat.policy);
        chat.tabs.set(tab.id, tab);
        const ready = tab.start().then(() => tab);
        this.starting.set(tab.id, ready);
        // `openTab` reports the failure for its own tab; a popup that failed just goes away.
        ready.catch(() => this.closeTab(tab.id).catch(() => {}));
    }

    private remove(id: string, reason: string): void {
        this.starting.delete(id);
        for (const chat of this.contexts.values()) {
            const tab = chat.tabs.get(id);
            if (!tab) continue;
            chat.tabs.delete(id);
            tab.close(new Error(reason));
            this.notify(chat.key);
        }
    }

    private notify(chat: string): void {
        for (const listener of this.listeners) listener(chat);
    }

    private reset(error: Error): void {
        const chats = [...this.contexts.values()];
        for (const chat of chats) for (const tab of chat.tabs.values()) tab.close(error);
        this.process = undefined;
        this.chromium = undefined;
        this.chats.clear();
        this.contexts.clear();
        this.starting.clear();
        clearTimeout(this.idle);
        for (const { key } of chats) this.notify(key);
    }
}
