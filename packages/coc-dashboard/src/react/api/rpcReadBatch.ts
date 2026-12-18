/**
 * Groups RPC reads started together into one `ServerService.BatchReads`
 * request per server.
 *
 * A page load starts 70 to 100 unary Get* / List* calls to one server within
 * a few milliseconds, and a browser sends only 6 requests at a time to one
 * server over HTTP/1.1, so most of them used to wait in the browser. Reads
 * that start within {@link BATCH_WINDOW_MS} of each other, for the same
 * server and through the same fetch, now go out as one streaming request;
 * the server runs them together and each caller gets its own Response as
 * soon as its read is answered, exactly as a direct call would have.
 *
 * Only servers known to serve BatchReads get batches: a GetServer answer
 * whose `methods` lists it turns batching on for that server (remembered in
 * localStorage, so the next page load batches from its first request), and
 * one that doesn't, or a batch the server refuses, turns it off. The first
 * read to a server the page knows nothing about asks its GetServer once, so
 * servers the page only reads from (remote repos in the sidebar) batch too. Writes,
 * streams and every other request pass straight through.
 *
 * `globalThis.__COC_RPC_BATCH__ = false` turns batching off for the page:
 * end-to-end tests that fake single RPCs with request routes set it.
 */

type FetchFn = (input: string, init?: RequestInit) => Promise<Response>;

/** How long a read waits for others to join its batch. */
export const BATCH_WINDOW_MS = 4;
/** Most reads per batch (the server's limit). */
export const MAX_BATCH_SIZE = 64;

const BATCH_METHOD = 'coc.v1.ServerService/BatchReads';
const READ_PATH = /^(.*)\/rpc\/([\w.]+\/(?:Get|List)[A-Z]\w*)$/;
const STORAGE_PREFIX = 'coc.batchReads:';
const GZIP_PREFIX = 'coc.batchGzip:';
/** Server.features key: this server's CORS allows Connect-Accept-Encoding, so pages on other origins may ask it for gzip. */
export const CROSS_ORIGIN_GZIP_FEATURE = 'batchReadsGzip';

/** Servers (by RPC base) known to allow a cross-origin batch to ask for gzip. */
const gzipOk = new Map<string, boolean>();

/** Whether a batch to `rpcBase` from another origin may send Connect-Accept-Encoding. */
export function crossOriginGzipAllowed(rpcBase: string): boolean {
    const known = gzipOk.get(rpcBase);
    if (known !== undefined) {return known;}
    const stored = storage()?.getItem(GZIP_PREFIX + rpcBase) === '1';
    gzipOk.set(rpcBase, stored);
    return stored;
}

function setCrossOriginGzipAllowed(rpcBase: string, on: boolean): void {
    gzipOk.set(rpcBase, on);
    try {
        if (on) {storage()?.setItem(GZIP_PREFIX + rpcBase, '1');} else {storage()?.removeItem(GZIP_PREFIX + rpcBase);}
    } catch { /* storage full or blocked: this page still knows */ }
}

/** Servers (by RPC base) known to serve BatchReads, this page. */
const supported = new Map<string, boolean>();
/** Servers this page already asked GetServer about, so it asks each once. */
const probed = new Set<string>();

function storage(): Storage | undefined {
    try { return globalThis.localStorage; } catch { return undefined; }
}

/** Whether batches go to the server at `rpcBase` (`''` = this page's server). */
export function batchReadsSupported(rpcBase: string): boolean {
    if ((globalThis as { __COC_RPC_BATCH__?: boolean }).__COC_RPC_BATCH__ === false) {return false;}
    const known = supported.get(rpcBase);
    if (known !== undefined) {return known;}
    const stored = storage()?.getItem(STORAGE_PREFIX + rpcBase) === '1';
    supported.set(rpcBase, stored);
    return stored;
}

/** Records whether the server at `rpcBase` serves BatchReads. */
export function setBatchReadsSupported(rpcBase: string, on: boolean): void {
    supported.set(rpcBase, on);
    try {
        if (on) {storage()?.setItem(STORAGE_PREFIX + rpcBase, '1');} else {storage()?.removeItem(STORAGE_PREFIX + rpcBase);}
    } catch { /* storage full or blocked: this page still knows */ }
}

/** Forgets every server's support (for tests). */
export function resetBatchReadsSupport(): void {
    supported.clear();
    probed.clear();
    gzipOk.clear();
    const store = storage();
    if (!store) {return;}
    for (let i = store.length - 1; i >= 0; i--) {
        const key = store.key(i);
        if (key?.startsWith(STORAGE_PREFIX) || key?.startsWith(GZIP_PREFIX)) {store.removeItem(key);}
    }
}

interface Waiting {
    method: string;
    body: string;
    init: RequestInit | undefined;
    url: string;
    resolve: (res: Response) => void;
    reject: (err: unknown) => void;
}

interface Pending {
    reads: Waiting[];
    timer: ReturnType<typeof setTimeout>;
}

/** Connect code name to HTTP status, as Connect servers answer unary errors. */
const HTTP_STATUS: Record<string, number> = {
    canceled: 499, unknown: 500, invalid_argument: 400, deadline_exceeded: 504, not_found: 404,
    already_exists: 409, permission_denied: 403, resource_exhausted: 429, failed_precondition: 400,
    aborted: 409, out_of_range: 400, unimplemented: 501, internal: 500, unavailable: 503,
    data_loss: 500, unauthenticated: 401,
};

function jsonResponse(body: string, status: number): Response {
    return new Response(body, { status, headers: { 'content-type': 'application/json' } });
}

function abortError(signal: AbortSignal): unknown {
    return signal.reason ?? new DOMException('The operation was aborted.', 'AbortError');
}

/** Envelope flags (Connect protocol): a gzip-compressed message, the stream's last message. */
const COMPRESSED = 0x01;
const END_STREAM = 0x02;

async function gunzip(bytes: Uint8Array): Promise<Uint8Array> {
    const stream = new Blob([bytes as BlobPart]).stream().pipeThrough(new DecompressionStream('gzip'));
    return new Uint8Array(await new Response(stream).arrayBuffer());
}

/** Yields each Connect envelope's flags and JSON text from a streaming body. */
async function* envelopes(body: ReadableStream<Uint8Array>): AsyncGenerator<{ flags: number; json: string }> {
    const reader = body.getReader();
    const decoder = new TextDecoder();
    let buffer = new Uint8Array(0);
    for (;;) {
        while (buffer.length >= 5) {
            const size = new DataView(buffer.buffer, buffer.byteOffset, buffer.length).getUint32(1);
            if (buffer.length < 5 + size) {break;}
            const flags = buffer[0];
            const payload = buffer.subarray(5, 5 + size);
            yield { flags, json: decoder.decode(flags & COMPRESSED ? await gunzip(payload) : payload) };
            buffer = buffer.slice(5 + size);
        }
        const { done, value } = await reader.read();
        if (done) {return;}
        const joined = new Uint8Array(buffer.length + value.length);
        joined.set(buffer);
        joined.set(value, buffer.length);
        buffer = joined;
    }
}

function encodeRequest(reads: Waiting[]): Uint8Array<ArrayBuffer> {
    const json = new TextEncoder().encode(JSON.stringify({ reads: reads.map(r => ({ method: r.method, requestJson: r.body })) }));
    const out = new Uint8Array(5 + json.length);
    new DataView(out.buffer).setUint32(1, json.length);
    out.set(json, 5);
    return out;
}

/**
 * Whether `rpcBase` is another origin than the page. A cross-origin batch must
 * send only headers every server's CORS allowlist has: servers before
 * Connect-Accept-Encoding was allowed refuse the preflight, and the batch never leaves.
 */
function crossOrigin(rpcBase: string): boolean {
    const here = (globalThis as { location?: { href?: string; origin?: string } }).location;
    if (!here?.href) {return false;}
    try { return new URL(rpcBase, here.href).origin !== new URL(here.href).origin; } catch { return false; }
}

/** The batch request's headers: the first read's, for a streaming JSON call. */
function batchHeaders(rpcBase: string, init: RequestInit | undefined): Headers {
    const headers = new Headers(init?.headers);
    headers.set('content-type', 'application/connect+json');
    headers.set('connect-protocol-version', '1');
    // Each answer comes back gzipped, as single reads do (Content-Encoding):
    // a batch is otherwise about 4x the bytes, which shows over SSH and tunnels.
    // Same origin needs no preflight; another server only once it says its CORS allows the header.
    if (typeof DecompressionStream === 'function' && (!crossOrigin(rpcBase) || crossOriginGzipAllowed(rpcBase))) {headers.set('connect-accept-encoding', 'gzip');}
    headers.delete('content-length');
    return headers;
}

/** Turns on batching for a server whose GetServer answer lists BatchReads (and off when it doesn't). */
function learnFromGetServer(rpcBase: string, res: Response): void {
    if (!res.ok) {return;}
    res.clone().json().then((body: { server?: { methods?: string[]; features?: Record<string, unknown> } }) => {
        const methods = body?.server?.methods;
        if (Array.isArray(methods)) {setBatchReadsSupported(rpcBase, methods.includes(BATCH_METHOD));}
        if (body?.server) {setCrossOriginGzipAllowed(rpcBase, body.server.features?.[CROSS_ORIGIN_GZIP_FEATURE] === true);}
    }).catch(() => { /* not JSON: learn nothing */ });
}

/** A unary JSON body as text (Connect sends bytes); undefined for anything else. */
function bodyText(body: RequestInit['body']): string | undefined {
    if (typeof body === 'string') {return body;}
    if (body instanceof Uint8Array) {return new TextDecoder().decode(body);}
    if (body instanceof ArrayBuffer) {return new TextDecoder().decode(new Uint8Array(body));}
    return undefined;
}

const wrapped = new WeakMap<object, FetchFn>();
const GLOBAL_KEY = {};

/**
 * Wraps `base` (default: the global fetch at call time) so reads started
 * together go to the server as one BatchReads request. The same `base`
 * always gets the same wrapper, so callers above it can key on identity.
 */
export function batchRpcReads(base?: FetchFn): FetchFn {
    const key: object = base ?? GLOBAL_KEY;
    const existing = wrapped.get(key);
    if (existing) {return existing;}
    const fetchImpl: FetchFn = base ?? ((i, o) => globalThis.fetch(i, o));
    const pending = new Map<string, Pending>();

    /**
     * Asks an unknown remote server's GetServer once, to learn whether it takes
     * batches. The page's own server (a relative base) is left to the page's own
     * GetServer, so same-origin reads never gain an extra request.
     */
    const probe = (rpcBase: string): void => {
        if (!/^https?:\/\//i.test(rpcBase)) {return;}
        if (probed.has(rpcBase) || supported.get(rpcBase) === true) {return;}
        if ((globalThis as { __COC_RPC_BATCH__?: boolean }).__COC_RPC_BATCH__ === false) {return;}
        probed.add(rpcBase);
        fetchImpl(`${rpcBase}/rpc/coc.v1.ServerService/GetServer`, {
            method: 'POST',
            headers: { 'content-type': 'application/json', 'connect-protocol-version': '1' },
            body: '{}',
        }).then(res => learnFromGetServer(rpcBase, res), () => undefined);
    };

    const sendAlone = (read: Waiting): void => {
        fetchImpl(read.url, read.init).then(read.resolve, read.reject);
    };

    const flush = (rpcBase: string): void => {
        const batch = pending.get(rpcBase);
        if (!batch) {return;}
        pending.delete(rpcBase);
        clearTimeout(batch.timer);
        const reads = batch.reads;
        if (reads.length === 1) {
            sendAlone(reads[0]);
            return;
        }
        void runBatch(rpcBase, reads);
    };

    const runBatch = async (rpcBase: string, reads: Waiting[]): Promise<void> => {
        const answered = new Set<number>();
        let res: Response;
        try {
            res = await fetchImpl(`${rpcBase}/rpc/${BATCH_METHOD}`, {
                method: 'POST',
                headers: batchHeaders(rpcBase, reads[0].init),
                body: encodeRequest(reads),
            });
        } catch {
            // The batch never got an answer (refused preflight, network): each read
            // goes alone, so a batch-only failure can't take the page down; a server
            // that is really down fails them one by one as before.
            for (const read of reads) {sendAlone(read);}
            return;
        }
        if (!res.ok || !res.body) {
            // Not served (an older server, a proxy): send each read alone, and stop batching here.
            if (res.status === 404 || res.status === 415 || res.status === 501) {setBatchReadsSupported(rpcBase, false);}
            for (const read of reads) {sendAlone(read);}
            return;
        }
        try {
            for await (const { flags, json } of envelopes(res.body)) {
                const msg = JSON.parse(json) as { index?: number; responseJson?: string; errorCode?: string; errorMessage?: string };
                if (flags & END_STREAM) {break;}
                const index = msg.index ?? 0;
                const read = reads[index];
                if (!read || answered.has(index)) {continue;}
                answered.add(index);
                if (msg.errorCode) {
                    read.resolve(jsonResponse(JSON.stringify({ code: msg.errorCode, message: msg.errorMessage ?? '' }), HTTP_STATUS[msg.errorCode] ?? 500));
                } else {
                    read.resolve(jsonResponse(msg.responseJson ?? '{}', 200));
                }
            }
        } catch {
            // Stream cut or unreadable: the reads it didn't answer go alone below.
        }
        // Reads the batch never answered (stream cut, batch-level error) are sent alone.
        reads.forEach((read, index) => {
            if (!answered.has(index)) {sendAlone(read);}
        });
    };

    const batched: FetchFn = (input, init) => {
        const url = String(input);
        const match = READ_PATH.exec(url);
        const body = bodyText(init?.body);
        const isUnaryJsonPost = (init?.method ?? 'GET').toUpperCase() === 'POST' && body !== undefined
            && (new Headers(init?.headers).get('content-type') ?? '').startsWith('application/json');
        if (!match || !isUnaryJsonPost) {return fetchImpl(input, init);}
        const [, rpcBase, method] = match;
        if (method === 'coc.v1.ServerService/GetServer') {
            probed.add(rpcBase);
            const answer = fetchImpl(input, init);
            answer.then(res => learnFromGetServer(rpcBase, res), () => undefined);
            return answer;
        }
        if (!batchReadsSupported(rpcBase)) {
            // The read goes first; the probe only teaches later reads.
            const answer = fetchImpl(input, init);
            probe(rpcBase);
            return answer;
        }
        const signal = init?.signal;
        if (signal?.aborted) {return Promise.reject(abortError(signal));}
        return new Promise<Response>((resolve, reject) => {
            const onAbort = () => reject(abortError(signal!));
            signal?.addEventListener('abort', onAbort, { once: true });
            const done = () => signal?.removeEventListener('abort', onAbort);
            // The batch runs without any one caller's signal; a caller that gives up just stops waiting.
            const { signal: _signal, ...rest } = init ?? {};
            const read: Waiting = {
                method, body, url, init: rest,
                resolve: res => { done(); resolve(res); },
                reject: err => { done(); reject(err); },
            };
            let batch = pending.get(rpcBase);
            if (!batch) {
                batch = { reads: [], timer: setTimeout(() => flush(rpcBase), BATCH_WINDOW_MS) };
                pending.set(rpcBase, batch);
            }
            batch.reads.push(read);
            if (batch.reads.length >= MAX_BATCH_SIZE) {flush(rpcBase);}
        });
    };
    wrapped.set(key, batched);
    return batched;
}
