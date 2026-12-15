/**
 * Shares one in-flight request between identical concurrent RPC reads.
 *
 * On page load many components ask the same server the same question at the
 * same moment (six GetSettings for the user scope, three GetExtension per
 * provider, five GetServer, ListChats twice with the same page...). A unary
 * Get* / List* call whose URL and JSON body match one already in flight
 * reuses that response (each caller reads its own clone) instead of sending
 * another request. Only concurrent calls are merged: once the response
 * arrives, the next call goes to the server again, so nothing is cached.
 */

type FetchFn = (input: string, init?: RequestInit) => Promise<Response>;

/** `/rpc/<package>.<Service>/<Get|List>Xyz` (unary reads). */
const READ_METHOD = /\/rpc\/[\w.]+\/(Get|List)[A-Z]\w*$/;

/** In-flight reads per underlying fetch, by URL and body. */
const inFlightByFetch = new WeakMap<object, Map<string, Promise<Response>>>();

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
        if ((init?.method ?? 'GET').toUpperCase() !== 'POST' || !READ_METHOD.test(url.split('?')[0]) || body === undefined || !isUnaryJson(init)) {
            return fetchImpl(input, init);
        }
        const owner: object = base ?? globalThis.fetch;
        let inFlight = inFlightByFetch.get(owner);
        if (!inFlight) {
            inFlight = new Map();
            inFlightByFetch.set(owner, inFlight);
        }
        const key = `${url}\n${body}`;
        let shared = inFlight.get(key);
        if (!shared) {
            // The shared request runs without any one caller's signal, so a caller
            // that gives up doesn't cancel it for the others.
            const { signal: _signal, ...rest } = init ?? {};
            shared = fetchImpl(input, rest);
            const map = inFlight;
            const done = () => { if (map.get(key) === shared) {map.delete(key);} };
            shared.then(done, done);
            inFlight.set(key, shared);
        }
        return cloneFor(shared, init?.signal);
    };
}
