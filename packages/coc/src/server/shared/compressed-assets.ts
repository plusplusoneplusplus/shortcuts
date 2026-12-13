/**
 * Compressed responses for the dashboard's static assets.
 *
 * The dashboard bundle is tens of MB of JavaScript, so sending it raw over a
 * Dev Tunnel or SSH forward takes minutes. This module compresses an asset once
 * (brotli, else gzip) off the event loop, keeps the result in a small in-memory
 * cache keyed by the asset's identity, and answers conditional requests with
 * 304 so a revisit costs no body at all.
 */

import * as http from 'http';
import * as zlib from 'zlib';

export type AssetEncoding = 'br' | 'gzip';

/** Bodies smaller than this are sent as-is: compression would not pay off. */
const MIN_COMPRESS_BYTES = 1024;

/** Upper bound on cached compressed bytes; the oldest entries are evicted past it. */
const MAX_CACHE_BYTES = 64 * 1024 * 1024;

/** Content types worth compressing (text-like). Images and fonts are already compressed. */
export function isCompressibleType(contentType: string): boolean {
    return /^(text\/|application\/(javascript|json|xml|wasm)|image\/svg\+xml)/i.test(contentType);
}

/**
 * Pick the response encoding from an Accept-Encoding header. Brotli wins when
 * offered; `q=0` opts an encoding out.
 */
export function pickEncoding(acceptEncoding: string | string[] | undefined): AssetEncoding | null {
    const header = Array.isArray(acceptEncoding) ? acceptEncoding.join(',') : (acceptEncoding ?? '');
    const offered = new Map<string, number>();
    for (const part of header.split(',')) {
        const [rawName, ...params] = part.trim().split(';');
        const name = rawName.trim().toLowerCase();
        if (!name) {continue;}
        let q = 1;
        for (const p of params) {
            const m = /^\s*q\s*=\s*([0-9.]+)\s*$/i.exec(p);
            if (m) {q = Number(m[1]);}
        }
        offered.set(name, q);
    }
    const ok = (name: string) => {
        const q = offered.get(name) ?? offered.get('*');
        return q !== undefined && q > 0;
    };
    if (ok('br')) {return 'br';}
    if (ok('gzip')) {return 'gzip';}
    return null;
}

function compress(body: Buffer, encoding: AssetEncoding): Promise<Buffer> {
    return new Promise((resolve, reject) => {
        const done = (err: Error | null, out: Buffer) => (err ? reject(err) : resolve(out));
        if (encoding === 'br') {
            // Quality 5 compresses ~20 MB in well under a second; 11 takes ~35 s
            // for a ~15% smaller result, which a server start can't afford.
            zlib.brotliCompress(body, {
                params: {
                    [zlib.constants.BROTLI_PARAM_QUALITY]: 5,
                    [zlib.constants.BROTLI_PARAM_SIZE_HINT]: body.length,
                },
            }, done);
        } else {
            zlib.gzip(body, { level: 6 }, done);
        }
    });
}

interface CacheEntry {
    promise: Promise<Buffer>;
    bytes: number;
}

/**
 * Memoizes compressed bodies by `${identity}:${encoding}`. Concurrent requests
 * for the same asset share one compression.
 */
export class CompressedAssetCache {
    private readonly entries = new Map<string, CacheEntry>();
    private totalBytes = 0;

    constructor(private readonly maxBytes = MAX_CACHE_BYTES) {}

    get(identity: string, body: Buffer, encoding: AssetEncoding): Promise<Buffer> {
        const key = `${identity}:${encoding}`;
        const hit = this.entries.get(key);
        if (hit) {
            // Refresh recency.
            this.entries.delete(key);
            this.entries.set(key, hit);
            return hit.promise;
        }
        const entry: CacheEntry = { promise: compress(body, encoding), bytes: 0 };
        this.entries.set(key, entry);
        entry.promise.then(
            out => {
                if (this.entries.get(key) !== entry) {return;}
                entry.bytes = out.length;
                this.totalBytes += out.length;
                this.evict(key);
            },
            () => {
                if (this.entries.get(key) === entry) {this.entries.delete(key);}
            },
        );
        return entry.promise;
    }

    /** Drop every cached encoding of identities that start with `prefix`. */
    invalidate(prefix: string): void {
        for (const [key, entry] of this.entries) {
            if (key.startsWith(prefix)) {
                this.entries.delete(key);
                this.totalBytes -= entry.bytes;
            }
        }
    }

    get size(): number {
        return this.totalBytes;
    }

    private evict(keep: string): void {
        for (const [key, entry] of this.entries) {
            if (this.totalBytes <= this.maxBytes) {return;}
            if (key === keep || entry.bytes === 0) {continue;}
            this.entries.delete(key);
            this.totalBytes -= entry.bytes;
        }
    }
}

/** Process-wide cache for dashboard assets. */
export const dashboardAssetCache = new CompressedAssetCache();

export interface SendAssetOptions {
    /** Stable identity of this exact body (path + mtime/hash). Keys the compression cache. */
    identity: string;
    body: Buffer;
    contentType: string;
    cacheControl: string;
    /** Strong ETag (quoted). Enables 304 on If-None-Match. */
    etag?: string;
    cache?: CompressedAssetCache;
}

function appendVary(res: http.ServerResponse, value: string): void {
    const existing = res.getHeader('Vary');
    const parts = (Array.isArray(existing) ? existing.join(',') : String(existing ?? ''))
        .split(',').map(s => s.trim()).filter(Boolean);
    if (!parts.some(p => p.toLowerCase() === value.toLowerCase())) {parts.push(value);}
    res.setHeader('Vary', parts.join(', '));
}

/**
 * Send an asset, compressed when the client accepts it, with caching headers.
 * HEAD gets the headers only.
 */
export async function sendAsset(req: http.IncomingMessage, res: http.ServerResponse, options: SendAssetOptions): Promise<void> {
    const { identity, body, contentType, cacheControl, etag } = options;
    const cache = options.cache ?? dashboardAssetCache;
    const compressible = isCompressibleType(contentType) && body.length >= MIN_COMPRESS_BYTES;
    if (compressible) {appendVary(res, 'Accept-Encoding');}

    if (etag && req.headers['if-none-match'] === etag) {
        res.writeHead(304, { 'ETag': etag, 'Cache-Control': cacheControl });
        res.end();
        return;
    }

    const encoding = compressible ? pickEncoding(req.headers['accept-encoding']) : null;
    let out = body;
    if (encoding) {
        try {
            out = await cache.get(identity, body, encoding);
        } catch {
            out = body;
        }
    }
    const headers: Record<string, string | number> = {
        'Content-Type': contentType,
        'Content-Length': out.length,
        'Cache-Control': cacheControl,
    };
    if (out !== body && encoding) {headers['Content-Encoding'] = encoding;}
    if (etag) {headers['ETag'] = etag;}
    res.writeHead(200, headers);
    res.end(req.method === 'HEAD' ? undefined : out);
}
