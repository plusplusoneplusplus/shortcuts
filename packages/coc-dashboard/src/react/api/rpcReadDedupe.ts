/**
 * Shares one in-flight request between identical concurrent RPC reads.
 *
 * On page load many components ask the same server the same question at the
 * same moment (six GetSettings for the user scope, three GetExtension per
 * provider, five GetServer, ListChats twice with the same page...). A unary
 * Get* / List* call whose URL and JSON body match one already in flight
 * reuses that response (each caller reads its own clone) instead of sending
 * another request. Every read is shared only while in flight, except the few
 * slow-changing ones in {@link REUSABLE_READS}: their answer also stays
 * shareable for {@link READ_REUSE_MS}, so the staggered repeats of one page
 * load cost nothing. Live data (chats, messages, queue, git state...) is never
 * reused once answered, because a stream event can arrive before the change
 * feed does. A write (RPC or REST), a server change signal
 * ({@link invalidateRpcReads}) and a body that asks for `refresh`/`force` end
 * that reuse.
 */

type FetchFn = (input: string, init?: RequestInit) => Promise<Response>;

/** `/rpc/<package>.<Service>/<Get|List>Xyz` (unary reads). */
const READ_METHOD = /\/rpc\/[\w.]+\/(Get|List)[A-Z]\w*$/;

/** How long a successful read stays shareable after it arrives. */
export const READ_REUSE_MS = 1_000;

/**
 * Reads whose answer may be reused for {@link READ_REUSE_MS} after it arrives,
 * with the only request fields that keep them slow-changing. A body with any
 * other field (git, badges, tasks, access, refresh, dataStats, file paths,
 * update checks, tool discovery, quota...) asks for live or on-demand data and
 * goes to the server. Each read changes only through a write (which ends the
 * sharing) or a server change signal, and one page load asks it many times:
 * - ListRepos {ids, all}: the repo list.
 * - GetServer {}: name, version and capabilities (no read mask, so no data stats).
 * - GetSettings {scope, keys}: values change only through UpdateSettings.
 * - GetExtension {id, projectId, chatId, repoId}: one installed skill, MCP server or provider.
 * - ListExtensions {kinds, projectId, chatId, available, repoId}: the installed list.
 * Not listed: GetStatus (working tree, changes with every file save).
 */
const REUSABLE_READS: Record<string, ReadonlySet<string>> = {
    ListRepos: new Set(['ids', 'all']),
    GetServer: new Set(),
    GetSettings: new Set(['scope', 'keys']),
    GetExtension: new Set(['id', 'projectId', 'chatId', 'repoId']),
    ListExtensions: new Set(['kinds', 'projectId', 'chatId', 'available', 'repoId']),
};

function methodName(url: string): string {
    const path = url.split('?')[0];
    return path.slice(path.lastIndexOf('/') + 1);
}

function isReusable(url: string, body: string): boolean {
    const allowed = REUSABLE_READS[methodName(url)];
    if (!allowed) {return false;}
    let parsed: unknown;
    try { parsed = body === '' ? {} : JSON.parse(body); } catch { return false; }
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {return false;}
    return Object.keys(parsed).every(field => allowed.has(field));
}

interface Shared {
    response: Promise<Response>;
    generation: number;
    /** The response arrived. */
    settled?: boolean;
}

/** In-flight and just-arrived reads per underlying fetch, by URL and body. */
const sharedByFetch = new WeakMap<object, Map<string, Shared>>();
let generation = 0;

/** Ends all sharing: reads started after this call reach the server. Call when the server says something changed. */
export function invalidateRpcReads(): void {
    generation++;
}

/**
 * Unary calls that do not change what a read answers. An explicit list: every
 * other call that is not a Get/List read ends the sharing (ResolveComments and
 * ResolveReviewThread change comments). ReportActiveRepo only marks which repo
 * is open: the git refresh it may start reaches readers through the server's
 * change signals, and letting it end the sharing made the page-load chat and
 * repo lists go out twice (it is sent between their first identical reads).
 */
const NON_MUTATING = new Set(['Compare', 'Diff', 'ReportActiveRepo', 'SearchChats', 'SearchFiles', 'SearchMessages']);

/** Entries held in the share maps (for tests). */
export function sharedReadCount(): number {
    return sharedCount;
}
let sharedCount = 0;

/** Ends the sharing around a state change that did not go through the RPC wrapper (for example a REST write). */
export function trackWrite<T>(write: Promise<T>): Promise<T> {
    invalidateRpcReads();
    write.then(invalidateRpcReads, invalidateRpcReads);
    return write;
}

const FORCES_FRESH = /"(?:refresh|force)"\s*:\s*true/;

function bodyKey(body: RequestInit['body']): string | undefined {
    if (body == null) {return '';}
    if (typeof body === 'string') {return body;}
    if (body instanceof Uint8Array) {return new TextDecoder().decode(body);}
    if (body instanceof ArrayBuffer) {return new TextDecoder().decode(new Uint8Array(body));}
    return undefined;
}

function isUnaryJson(init: RequestInit | undefined): boolean {
    const headers = new Headers(init?.headers);
    return (headers.get('content-type') ?? '').startsWith('application/json');
}

function abortError(signal: AbortSignal): unknown {
    return signal.reason ?? new DOMException('The operation was aborted.', 'AbortError');
}

/** Resolves with `shared`'s clone, or rejects when `signal` aborts first. */
function cloneFor(shared: Promise<Response>, signal: AbortSignal | null | undefined): Promise<Response> {
    const clone = shared.then(res => res.clone());
    if (!signal) {return clone;}
    if (signal.aborted) {return Promise.reject(abortError(signal));}
    return new Promise<Response>((resolve, reject) => {
        const onAbort = () => reject(abortError(signal));
        signal.addEventListener('abort', onAbort, { once: true });
        clone.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort));
    });
}

/**
 * Wraps `base` (default: the global fetch at call time) so identical
 * concurrent RPC reads share one request. Other calls pass straight through.
 * Reads share by `ownerOf()` (default: `base`), so wrappers over one fetch
 * share with each other.
 */
export function dedupeRpcReads(base?: FetchFn, ownerOf?: () => object): FetchFn {
    return (input, init) => {
        const fetchImpl: FetchFn = base ?? ((i, o) => globalThis.fetch(i, o));
        const url = String(input);
        const body = bodyKey(init?.body);
        const unaryPost = (init?.method ?? 'GET').toUpperCase() === 'POST' && body !== undefined && isUnaryJson(init);
        if (!unaryPost || !READ_METHOD.test(url.split('?')[0])) {
            if (unaryPost && url.includes('/rpc/') && !NON_MUTATING.has(methodName(url))) {
                // Reads that overlap the write may have seen either side of it.
                return trackWrite(fetchImpl(input, init));
            }
            return fetchImpl(input, init);
        }
        const owner: object = ownerOf?.() ?? base ?? globalThis.fetch;
        let shares = sharedByFetch.get(owner);
        if (!shares) {
            shares = new Map();
            sharedByFetch.set(owner, shares);
        }
        const key = `${url}\n${body}`;
        let shared = shares.get(key);
        if (shared && (shared.generation !== generation || (shared.settled && FORCES_FRESH.test(body)))) {
            shared = undefined;
        }
        if (!shared) {
            // The shared request runs without any one caller's signal, so a caller
            // that gives up doesn't cancel it for the others.
            const { signal: _signal, ...rest } = init ?? {};
            const created: Shared = { response: fetchImpl(input, rest), generation };
            shared = created;
            const map = shares;
            sharedCount++;
            let removed = false;
            const drop = () => {
                if (removed) {return;}
                removed = true;
                sharedCount--;
                if (map.get(key) === created) {map.delete(key);}
            };
            created.response.then(res => {
                created.settled = true;
                if (res.ok && created.generation === generation && isReusable(url.split('?')[0], body)) {
                    const timer = setTimeout(drop, READ_REUSE_MS);
                    (timer as { unref?: () => void }).unref?.();
                } else {drop();}
            }, drop);
            shares.set(key, created);
        }
        return cloneFor(shared.response, init?.signal);
    };
}
