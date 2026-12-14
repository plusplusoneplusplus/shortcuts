import * as http from 'http';
import { Socket } from 'net';
import { Code, ConnectError } from '@connectrpc/connect';
import type { Route } from '../types';

/**
 * Runs route handlers that are no longer served over HTTP, in process.
 *
 * An area whose REST routes moved to an RPC service keeps its old handler
 * logic in a private route table (never registered on the HTTP router) and
 * its RPC service calls them through {@link createInProcessRoutes}. The
 * handlers see an ordinary request and response, so their parsing,
 * validation and error answers stay as they were; nothing about them is
 * reachable from outside the RPC service.
 */
export interface InProcessRoutes {
    /** Calls the route matching `method` + `pathname` (with query) and returns its JSON answer. */
    json<T>(method: string, pathname: string, body?: unknown): Promise<T>;
}

export interface InProcessAnswer {
    status: number;
    body: unknown;
}

/** Maps an HTTP error status to the Connect code the RPC services use. */
export function connectCodeForStatus(status: number): Code {
    return status === 404 ? Code.NotFound
        : status === 400 ? Code.InvalidArgument
            : status === 403 ? Code.PermissionDenied
                : status === 409 ? Code.FailedPrecondition
                    : status === 501 ? Code.Unimplemented
                        : status === 502 || status === 503 ? Code.Unavailable : Code.Internal;
}

function findRoute(routes: readonly Route[], method: string, pathname: string): { route: Route; match?: RegExpMatchArray } | undefined {
    for (const route of routes) {
        if (route.method && route.method !== method) {continue;}
        if (typeof route.pattern === 'string') {
            if (route.pattern === pathname) {return { route };}
        } else {
            const match = pathname.match(route.pattern);
            if (match) {return { route, match };}
        }
    }
    return undefined;
}

/** Runs one request through `routes` and returns its raw status and parsed body. */
export async function dispatchInProcess(routes: readonly Route[], method: string, target: string, body?: unknown): Promise<InProcessAnswer> {
    const pathname = target.split('?')[0];
    const found = findRoute(routes, method, pathname);
    if (!found) {return { status: 404, body: { error: `No route for ${method} ${pathname}` } };}

    const req = new http.IncomingMessage(new Socket());
    req.method = method;
    req.url = target;
    req.headers = { host: 'localhost', ...(body === undefined ? {} : { 'content-type': 'application/json' }) };
    const payload = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
    const res = new http.ServerResponse(req);

    const chunks: Buffer[] = [];
    let status = 200;
    const finished = new Promise<void>(resolve => {
        res.writeHead = ((code: number, ...rest: unknown[]) => {
            status = code;
            for (const arg of rest) {
                if (arg && typeof arg === 'object') {
                    for (const [k, v] of Object.entries(arg as Record<string, unknown>)) {res.setHeader(k, v as string);}
                }
            }
            return res;
        }) as typeof res.writeHead;
        res.write = ((chunk: unknown) => {
            if (chunk !== undefined && chunk !== null) {chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));}
            return true;
        }) as typeof res.write;
        res.end = ((chunk?: unknown) => {
            if (chunk !== undefined && chunk !== null && typeof chunk !== 'function') {
                chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
            }
            if (res.statusCode && status === 200 && res.statusCode !== 200) {status = res.statusCode;}
            resolve();
            return res;
        }) as typeof res.end;
    });

    const run = Promise.resolve(found.route.handler(req, res, found.match));
    // Feed the body after the handler attached its listeners.
    queueMicrotask(() => {
        if (payload) {req.push(payload);}
        req.push(null);
    });
    try {
        await Promise.race([run.then(() => finished), finished]);
    } catch (err) {
        return { status: 500, body: { error: err instanceof Error ? err.message : String(err) } };
    }

    const raw = Buffer.concat(chunks);
    const text = res.getHeader('content-encoding') === 'gzip'
        ? (await import('zlib')).gunzipSync(raw).toString('utf-8')
        : raw.toString('utf-8');
    let parsed: unknown = {};
    if (text) {
        try { parsed = JSON.parse(text); } catch { parsed = { error: text }; }
    }
    return { status, body: parsed };
}

/** {@link InProcessRoutes} over a private route table; error statuses become ConnectErrors. */
export function createInProcessRoutes(routes: readonly Route[]): InProcessRoutes {
    return {
        async json<T>(method: string, pathname: string, body?: unknown): Promise<T> {
            const answer = await dispatchInProcess(routes, method, pathname, body);
            if (answer.status >= 400) {
                const message = (answer.body as { error?: string } | undefined)?.error || `HTTP ${answer.status}`;
                throw new ConnectError(message, connectCodeForStatus(answer.status));
            }
            return answer.body as T;
        },
    };
}
