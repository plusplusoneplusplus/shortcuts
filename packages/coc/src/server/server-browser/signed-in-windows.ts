import type { BrowserStreamCookie } from '@plusplusoneplusplus/coc-shared/coc';
import type { ServerBrowser } from './server-browser';

const LONGEST_MS = 8 * 60 * 60_000;
const UNWATCHED_MS = 15 * 60_000;

export interface SignedInWindowLimits {
    longestMs?: number;
    unwatchedMs?: number;
}

/**
 * Ends the windows that hold a shared sign-in: when the user stops, some time after their last viewer
 * left, and after eight hours at the latest. A window's cookies live only in Chromium's memory.
 */
export class SignedInWindows {
    private readonly open = new Map<string, { longest: ReturnType<typeof setTimeout>; unwatched?: ReturnType<typeof setTimeout> }>();

    constructor(private readonly browser: ServerBrowser, private readonly limits: SignedInWindowLimits = {}) {}

    has(key: string): boolean { return this.open.has(key); }

    async share(key: string, url: string, cookies: readonly BrowserStreamCookie[]): Promise<void> {
        if (!this.open.has(key)) this.open.set(key, { longest: this.endAfter(key, this.limits.longestMs ?? LONGEST_MS) });
        try { await this.browser.openSignedIn(key, url, cookies); }
        catch (error) {
            // A first share that failed leaves nothing worth keeping.
            if (!this.browser.currentTabs(key).length) await this.end(key);
            throw error;
        }
        // Sharing was stopped while the page opened, so nothing would end this window any more.
        if (!this.open.has(key)) {
            await this.browser.closeChat(key).catch(() => {});
            throw new Error('Sign-in sharing was stopped');
        }
    }

    /** Tells whether any viewer of the window is connected. */
    watched(key: string, watched: boolean): void {
        const window = this.open.get(key);
        if (!window) return;
        clearTimeout(window.unwatched);
        window.unwatched = watched ? undefined : this.endAfter(key, this.limits.unwatchedMs ?? UNWATCHED_MS);
    }

    async end(key: string): Promise<void> {
        const window = this.open.get(key);
        if (!window) return;
        this.open.delete(key);
        clearTimeout(window.longest);
        clearTimeout(window.unwatched);
        await this.browser.closeChat(key).catch(() => {});
    }

    async endAll(): Promise<void> {
        await Promise.all([...this.open.keys()].map(key => this.end(key)));
    }

    private endAfter(key: string, ms: number): ReturnType<typeof setTimeout> {
        const timer = setTimeout(() => { void this.end(key); }, ms);
        timer.unref();
        return timer;
    }
}
