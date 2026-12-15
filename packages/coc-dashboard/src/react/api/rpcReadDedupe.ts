/**
 * Shares one in-flight request between identical concurrent RPC reads.
 *
 * On page load many components ask the same server the same question at the
 * same moment (six GetSettings for the user scope, three GetExtension per
 * provider, five GetServer, ListChats twice with the same page...). A unary
 * Get* / List* call whose URL and JSON body match one already in flight
 * reuses that response (each caller reads its own clone) instead of sending
 * another request. A successful response also stays shareable for
 * {@link READ_REUSE_MS}, so the staggered repeats of one page load (the same
 * read asked again a few hundred ms later by another component) cost nothing.
 * Any unary write, any server change signal ({@link invalidateRpcReads}) and a
 * body that asks for `refresh`/`force` ends that reuse, so a read that follows
 * a change always reaches the server.
 */

type FetchFn = (input: string, init?: RequestInit) => Promise<Response>;

/** `/rpc/<package>.<Service>/<Get|List>Xyz` (unary reads). */
const READ_METHOD = /\/rpc\/[\w.]+\/(Get|List)[A-Z]\w*$/;

/** How long a successful read stays shareable after it arrives. */
export const READ_REUSE_MS = 1_000;

interface Shared {
    response: Promise<Response>;
    /** Set when the response arrived: the time after which it is no longer shared. */
    reusableUntil?: number;
    generation: number;
}

/** In-flight and just-arrived reads per underlying fetch, by URL and body. */
const sharedByFetch = new WeakMap<object, Map<string, Shared>>();
let generation = 0;

/** Ends all sharing: reads started after this call reach the server. Call when the server says something changed. */
export function invalidateRpcReads(): void {
    generation++;
}

/** Unary calls that do not change server state (they only look or report). */
const NON_MUTATING = /\/rpc\/[\w.]+\/(Report|Compare|Search|Check|Preview|Resolve|Validate|Find|Count|Diff)[A-Z]\w*$/;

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
 */
export function dedupeRpcReads(base?: FetchFn): FetchFn {
    return (input, init) => {
        const fetchImpl: FetchFn = base ?? ((i, o) => globalThis.fetch(i, o));
        const url = String(input);
        const body = bodyKey(init?.body);
        const unaryPost = (init?.method ?? 'GET').toUpperCase() === 'POST' && body !== undefined && isUnaryJson(init);
        if (!unaryPost || !READ_METHOD.test(url.split('?')[0])) {
            if (unaryPost && url.includes('/rpc/') && !NON_MUTATING.test(url.split('?')[0])) {
                // Reads that overlap the write may have seen either side of it.
                invalidateRpcReads();
                const written = fetchImpl(input, init);
                written.then(invalidateRpcReads, invalidateRpcReads);
                return written;
            }
            return fetchImpl(input, init);
        }
        const owner: object = base ?? globalThis.fetch;
        let shares = sharedByFetch.get(owner);
        if (!shares) {
            shares = new Map();
            sharedByFetch.set(owner, shares);
        }
        const key = `${url}\n${body}`;
        let shared = shares.get(key);
        if (shared && (shared.generation !== generation
            || (shared.reusableUntil !== undefined && (shared.reusableUntil <= Date.now() || FORCES_FRESH.test(body))))) {
            shared = undefined;
        }
        if (!shared) {
            // The shared request runs without any one caller's signal, so a caller
            // that gives up doesn't cancel it for the others.
            const { signal: _signal, ...rest } = init ?? {};
            const created: Shared = { response: fetchImpl(input, rest), generation };
            shared = created;
            const map = shares;
            const drop = () => { if (map.get(key) === created) {map.delete(key);} };
            created.response.then(res => {
                if (res.ok && created.generation === generation) {created.reusableUntil = Date.now() + READ_REUSE_MS;} else {drop();}
            }, drop);
            shares.set(key, created);
        }
        return cloneFor(shared.response, init?.signal);
    };
}
