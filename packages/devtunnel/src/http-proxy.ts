import { request, type ClientRequest, type IncomingHttpHeaders, type IncomingMessage, type OutgoingHttpHeaders, type ServerResponse } from 'node:http';

const HEADER_TIMEOUT_MS = 30_000;
const HOP_HEADERS = new Set([
    'connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization',
    'proxy-connection', 'te', 'trailer', 'transfer-encoding', 'upgrade',
]);

/** Operator-selected origin only: no DNS, credentials, base path, query or fragment. */
export function validateHttpUpstream(raw: string): string {
    const match = /^http:\/\/(127\.0\.0\.1|\[::1\]):([1-9]\d{0,4})\/?$/.exec(raw);
    if (!match || match[0] !== raw || Number(match[2]) > 65535) throw new Error('Invalid HTTP upstream');
    return raw;
}

/** Validate without URL normalization; the original query bytes remain untouched. */
export function validateHttpTarget(raw: string): string {
    if (!raw.startsWith('/') || raw.startsWith('//') || /[^\x21-\x7e]|[\\#]/.test(raw)
        || /%(?![\da-f]{2})|%(?:0[\da-f]|1[\da-f]|7f|5c)/i.test(raw)) {
        throw new Error('Invalid HTTP request target');
    }
    const path = raw.split('?', 1)[0];
    // Encoded separators and nested escapes must not change routing after decoding.
    if (/%(?:2f|25)/i.test(path)) throw new Error('Invalid HTTP request target');
    let decoded: string;
    try { decoded = decodeURIComponent(path); } catch { throw new Error('Invalid HTTP request target'); }
    if (decoded.split('/').some((part) => part === '.' || part === '..')) {
        throw new Error('Invalid HTTP request target');
    }
    return raw;
}

/** Transport credentials never become daemon credentials; only caller Teapot tokens pass through. */
export function sanitizeHttpHeaders(headers: IncomingHttpHeaders, direction: 'request' | 'response'): OutgoingHttpHeaders {
    const blocked = new Set(HOP_HEADERS);
    for (const [name, value] of Object.entries(headers)) {
        if (name.toLowerCase() === 'connection') {
            for (const token of (Array.isArray(value) ? value.join(',') : value ?? '').split(',')) {
                blocked.add(token.trim().toLowerCase());
            }
        }
    }
    const result: OutgoingHttpHeaders = {};
    for (const [name, value] of Object.entries(headers)) {
        const lower = name.toLowerCase();
        if (blocked.has(lower) || value === undefined) continue;
        if (direction === 'request' && (['host', 'authorization', 'cookie', 'cookie2', 'forwarded', 'expect'].includes(lower)
            || /^x-(?:coc-device(?:-|$)|tunnel-auth|forwarded|gateway|shortcuts)/.test(lower))) continue;
        if (direction === 'response' && ['set-cookie', 'set-cookie2', 'location'].includes(lower)) continue;
        result[lower] = value;
    }
    return result;
}

export interface HttpProxyOptions {
    upstream: string;
    path: string;
    signal?: AbortSignal;
    /** Final-response-header deadline, at most 30 seconds; never a response-body timeout. */
    headerTimeoutMs?: number;
}

/**
 * The host authorizes the caller and selected instance before invoking this proxy.
 * Teapot owns operation/session authorization. No ambient daemon token is injected.
 * Redirects fail closed: a new route has not passed host authorization. Cache 304 passes.
 * WebSocket/CONNECT tunnels and browser cookie/redirect handling are not supported.
 */
export function proxyHttpRequest(req: IncomingMessage, res: ServerResponse, options: HttpProxyOptions): Promise<void> {
    return new Promise((resolve) => {
        let outgoing: ClientRequest | undefined;
        let incoming: IncomingMessage | undefined;
        let deadline: ReturnType<typeof setTimeout> | undefined;
        let settled = false;

        const clearDeadline = () => {
            if (deadline !== undefined) clearTimeout(deadline);
            deadline = undefined;
        };
        const finish = () => {
            if (settled) return;
            settled = true;
            clearDeadline();
            req.removeListener('aborted', cancel);
            res.removeListener('close', cancel);
            res.removeListener('finish', finish);
            options.signal?.removeEventListener('abort', cancel);
            if (outgoing) req.unpipe(outgoing);
            incoming?.unpipe(res);
            outgoing?.destroy();
            incoming?.destroy();
            resolve();
        };
        const cancel = () => {
            if (settled) return;
            res.destroy();
            finish();
        };
        const fail = (status = 502) => {
            if (settled) return;
            if (!res.headersSent && !res.destroyed) {
                try {
                    res.writeHead(status, { 'content-type': 'text/plain; charset=utf-8', connection: 'close' });
                    res.end(status === 400 ? 'Bad Request' : status === 504 ? 'Gateway Timeout' : 'Bad Gateway');
                } catch { res.destroy(); }
            } else {
                res.destroy();
            }
            finish();
        };

        req.once('aborted', cancel);
        res.once('close', cancel);
        res.once('finish', finish);
        // Keep error guards attached: destroy() can emit an error after cancellation.
        req.once('error', cancel);
        res.once('error', cancel);
        options.signal?.addEventListener('abort', cancel, { once: true });
        if (options.signal?.aborted || req.aborted || res.destroyed || res.writableEnded) {
            cancel();
            return;
        }

        let upstream: URL;
        try { upstream = new URL(validateHttpUpstream(options.upstream)); } catch { fail(); return; }
        try { validateHttpTarget(options.path); } catch { fail(400); return; }
        const timeout = options.headerTimeoutMs ?? HEADER_TIMEOUT_MS;
        if (!Number.isFinite(timeout) || timeout <= 0 || timeout > HEADER_TIMEOUT_MS) { fail(); return; }
        if (req.method === 'CONNECT' || req.headers.upgrade !== undefined
            || String(req.headers.connection ?? '').split(',').some((v) => v.trim().toLowerCase() === 'upgrade')) {
            fail(400);
            return;
        }

        try {
            const headers = sanitizeHttpHeaders(req.headers, 'request');
            // Node does not automatically frame streamed GET/DELETE/OPTIONS bodies.
            if (req.headers['transfer-encoding'] !== undefined && req.headers['content-length'] === undefined) {
                headers['transfer-encoding'] = 'chunked';
            }
            outgoing = request({
                protocol: 'http:',
                hostname: upstream.hostname.replace(/^\[|\]$/g, ''),
                port: upstream.port || '80',
                method: req.method,
                path: options.path,
                headers: { ...headers, host: upstream.host },
                agent: false,
            });
            outgoing.once('error', () => fail());
            outgoing.once('upgrade', (_response, socket) => { socket.destroy(); fail(); });
            outgoing.once('response', (response) => {
                incoming = response;
                clearDeadline();
                response.once('error', () => fail());
                response.once('aborted', () => fail());
                if (settled) { response.destroy(); return; }
                const status = response.statusCode ?? 502;
                if (status >= 300 && status < 400 && status !== 304) { fail(); return; }
                try {
                    res.writeHead(status, sanitizeHttpHeaders(response.headers, 'response'));
                    res.flushHeaders();
                    response.pipe(res);
                } catch { fail(); }
            });
            deadline = setTimeout(() => fail(504), timeout);
            req.pipe(outgoing);
        } catch { fail(); }
    });
}
