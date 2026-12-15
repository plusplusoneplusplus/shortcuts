/**
 * Background reads (Ralph attention, git info, unseen counts, extensions)
 * wait for the open chat on a project page: a browser sends six requests per
 * server at a time, and the chat's own reads queue behind them otherwise.
 * They start once the first chat messages have loaded, or after
 * {@link BACKGROUND_READ_DELAY_MS}, whichever comes first. Pages that open no
 * chat are not held.
 */

export const BACKGROUND_READ_DELAY_MS = 3_000;

let released = false;
let release: () => void = () => {};
let timer: ReturnType<typeof setTimeout> | undefined;
let gate: Promise<void> = Promise.resolve();

/** True when the hash opens a project or one of its chats (a chat is read on load). */
function opensChat(hash: string): boolean {
    const [head, a, b, c, d] = hash.split('?')[0].replace(/^#\/?/, '').split('/');
    if (head !== 'repos' || !a) {return false;}
    if (!b || b === 'project') {return true;}
    if (b === 'chats' || b === 'activity') {return !!c;}
    return b === 'remote-chats' && !!c && !!d;
}

/** Start holding for the page's current hash. Runs once at load; tests call it again. */
export function holdBackgroundReads(hash: string = typeof window === 'undefined' ? '' : window.location.hash): void {
    clearTimeout(timer);
    if (!opensChat(hash)) {
        released = true;
        gate = Promise.resolve();
        return;
    }
    released = false;
    gate = new Promise<void>(resolve => { release = resolve; });
    timer = setTimeout(releaseBackgroundReads, BACKGROUND_READ_DELAY_MS);
}

/** The first chat messages are in (or the read failed): let the background reads go. */
export function releaseBackgroundReads(): void {
    if (released) {return;}
    released = true;
    clearTimeout(timer);
    release();
}

/** Resolves when background reads may start. */
export function backgroundReadsReady(): Promise<void> {
    return gate;
}

/** Runs `read` once background reads may start. */
export function afterOpenChat<T>(read: () => Promise<T>): Promise<T> {
    return released ? read() : gate.then(read);
}

holdBackgroundReads();

// Moving to a page that reads no chat frees the reads at once.
if (typeof window !== 'undefined') {
    window.addEventListener('hashchange', () => {
        if (!opensChat(window.location.hash)) {releaseBackgroundReads();}
    });
}
