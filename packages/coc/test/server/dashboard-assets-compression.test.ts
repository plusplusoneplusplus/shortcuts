/**
 * Dashboard asset delivery: hashed /assets/ bundle URLs, compression and
 * caching headers (so the dashboard loads over slow remote links).
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as fs from 'fs';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';
import * as zlib from 'zlib';
import { createRequestHandler } from '../../src/server/router';
import { CompressedAssetCache, isCompressibleType, pickEncoding, sendAsset } from '../../src/server/shared/compressed-assets';
import { dashboardAssetUrl, generateDashboardHtml, getDashboardAsset } from '../../src/server/spa/html-template';

describe('pickEncoding', () => {
    it('prefers brotli, then gzip', () => {
        expect(pickEncoding('gzip, deflate, br')).toBe('br');
        expect(pickEncoding('gzip, deflate')).toBe('gzip');
        expect(pickEncoding('deflate')).toBeNull();
        expect(pickEncoding(undefined)).toBeNull();
        expect(pickEncoding('')).toBeNull();
    });

    it('honours q=0 and wildcards', () => {
        expect(pickEncoding('br;q=0, gzip')).toBe('gzip');
        expect(pickEncoding('br;q=0, gzip;q=0')).toBeNull();
        expect(pickEncoding('*')).toBe('br');
        expect(pickEncoding('*, br;q=0')).toBe('gzip');
    });
});

describe('isCompressibleType', () => {
    it('accepts text-like types and rejects binary ones', () => {
        expect(isCompressibleType('application/javascript; charset=utf-8')).toBe(true);
        expect(isCompressibleType('text/css; charset=utf-8')).toBe(true);
        expect(isCompressibleType('image/svg+xml')).toBe(true);
        expect(isCompressibleType('image/png')).toBe(false);
        expect(isCompressibleType('font/woff2')).toBe(false);
    });
});

describe('CompressedAssetCache', () => {
    it('shares one compression between concurrent requests and round-trips', async () => {
        const cache = new CompressedAssetCache();
        const body = Buffer.from('x'.repeat(10_000));
        const [a, b] = await Promise.all([cache.get('id', body, 'br'), cache.get('id', body, 'br')]);
        expect(a).toBe(b);
        expect(zlib.brotliDecompressSync(a).equals(body)).toBe(true);
        const gz = await cache.get('id', body, 'gzip');
        expect(zlib.gunzipSync(gz).equals(body)).toBe(true);
        expect(cache.size).toBe(a.length + gz.length);
    });

    it('evicts the oldest entries past its byte budget', async () => {
        const random = (n: number) => Buffer.from(Array.from({ length: n }, () => Math.floor(Math.random() * 256)));
        const cache = new CompressedAssetCache(15_000);
        const first = await cache.get('one', random(10_000), 'gzip');
        await cache.get('two', random(10_000), 'gzip');
        expect(cache.size).toBeLessThanOrEqual(15_000);
        // 'one' was evicted, so asking again compresses afresh (a new buffer).
        const again = await cache.get('one', random(10_000), 'gzip');
        expect(again).not.toBe(first);
    });

    it('invalidates by identity prefix', async () => {
        const cache = new CompressedAssetCache();
        await cache.get('bundle:js:aaa', Buffer.from('y'.repeat(5000)), 'gzip');
        expect(cache.size).toBeGreaterThan(0);
        cache.invalidate('bundle:');
        expect(cache.size).toBe(0);
    });
});

// ---------------------------------------------------------------------------
// HTTP behaviour
// ---------------------------------------------------------------------------

interface RawResponse {
    status: number;
    headers: http.IncomingHttpHeaders;
    body: Buffer;
}

function get(url: string, headers: Record<string, string> = {}, method = 'GET'): Promise<RawResponse> {
    return new Promise((resolve, reject) => {
        const req = http.request(url, { method, headers }, res => {
            const chunks: Buffer[] = [];
            res.on('data', c => chunks.push(c));
            res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) }));
        });
        req.on('error', reject);
        req.end();
    });
}

function decode(res: RawResponse): Buffer {
    const enc = res.headers['content-encoding'];
    if (enc === 'br') {return zlib.brotliDecompressSync(res.body);}
    if (enc === 'gzip') {return zlib.gunzipSync(res.body);}
    return res.body;
}

describe('dashboard asset routes', () => {
    let server: http.Server;
    let baseUrl: string;
    let staticDir: string;
    const workerBody = 'self.onmessage = () => {};\n'.repeat(500);

    beforeAll(async () => {
        staticDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-assets-'));
        fs.writeFileSync(path.join(staticDir, 'editor.worker.js'), workerBody);
        fs.writeFileSync(path.join(staticDir, 'logo.png'), Buffer.alloc(4096, 1));
        const handler = createRequestHandler({
            routes: [],
            spaHtml: () => generateDashboardHtml(),
            store: { getProcessCount: async () => 0 } as never,
            staticDir,
        });
        server = http.createServer(handler);
        await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()));
        baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    });

    afterAll(async () => {
        await new Promise<void>(resolve => server.close(() => resolve()));
        fs.rmSync(staticDir, { recursive: true, force: true });
    });

    it('serves the hashed bundle compressed and immutable', async () => {
        const asset = getDashboardAsset('js');
        const res = await get(baseUrl + dashboardAssetUrl('js'), { 'Accept-Encoding': 'gzip, br' });
        expect(res.status).toBe(200);
        expect(res.headers['cache-control']).toBe('public, max-age=31536000, immutable');
        expect(res.headers['etag']).toBe(`"${asset.hash}"`);
        expect(String(res.headers['vary'])).toMatch(/Accept-Encoding/);
        expect(res.headers['content-type']).toMatch(/javascript/);
        if (asset.bytes.length >= 1024) {
            expect(res.headers['content-encoding']).toBe('br');
            expect(res.body.length).toBeLessThan(asset.bytes.length);
        }
        expect(decode(res).equals(asset.bytes)).toBe(true);
    });

    it('serves gzip when brotli is not accepted, identity when nothing is', async () => {
        const asset = getDashboardAsset('css');
        const gz = await get(baseUrl + dashboardAssetUrl('css'), { 'Accept-Encoding': 'gzip' });
        expect(decode(gz).equals(asset.bytes)).toBe(true);
        if (asset.bytes.length >= 1024) {expect(gz.headers['content-encoding']).toBe('gzip');}
        const plain = await get(baseUrl + dashboardAssetUrl('css'));
        expect(plain.headers['content-encoding']).toBeUndefined();
        expect(plain.body.equals(asset.bytes)).toBe(true);
    });

    it('answers If-None-Match with 304', async () => {
        const asset = getDashboardAsset('js');
        const res = await get(baseUrl + dashboardAssetUrl('js'), { 'If-None-Match': `"${asset.hash}"` });
        expect(res.status).toBe(304);
        expect(res.body.length).toBe(0);
    });

    it('serves a stale hash with the current bundle but without long caching', async () => {
        const res = await get(baseUrl + '/assets/bundle.0000000000000000.js');
        expect(res.status).toBe(200);
        expect(res.headers['cache-control']).toBe('no-cache');
        expect(res.body.equals(getDashboardAsset('js').bytes)).toBe(true);
    });

    it('HEAD returns headers only', async () => {
        const res = await get(baseUrl + dashboardAssetUrl('js'), { 'Accept-Encoding': 'gzip' }, 'HEAD');
        expect(res.status).toBe(200);
        expect(res.body.length).toBe(0);
    });

    it('compresses text files in the static dir and revalidates them by ETag', async () => {
        const res = await get(baseUrl + '/editor.worker.js', { 'Accept-Encoding': 'gzip' });
        expect(res.status).toBe(200);
        expect(res.headers['content-encoding']).toBe('gzip');
        expect(decode(res).toString()).toBe(workerBody);
        const etag = String(res.headers['etag']);
        expect(etag).toMatch(/^"[0-9a-f]+-[0-9a-f]+"$/);
        const again = await get(baseUrl + '/editor.worker.js', { 'If-None-Match': etag });
        expect(again.status).toBe(304);
    });

    it('leaves binary static files uncompressed', async () => {
        const res = await get(baseUrl + '/logo.png', { 'Accept-Encoding': 'gzip, br' });
        expect(res.status).toBe(200);
        expect(res.headers['content-encoding']).toBeUndefined();
        expect(res.body.length).toBe(4096);
    });

    it('does not serve files outside the static dir', async () => {
        const outside = path.join(path.dirname(staticDir), `${path.basename(staticDir)}-secret.js`);
        fs.writeFileSync(outside, 'secret');
        try {
            const res = await get(`${baseUrl}/..%2F${path.basename(outside)}`);
            expect(res.body.toString()).not.toBe('secret');
        } finally {
            fs.rmSync(outside, { force: true });
        }
    });

    it('serves a small index page that links the assets', async () => {
        const res = await get(baseUrl + '/');
        expect(res.status).toBe(200);
        const html = res.body.toString();
        expect(html).toContain(dashboardAssetUrl('js'));
        expect(html).toContain(dashboardAssetUrl('css'));
        expect(res.body.length).toBeLessThan(20_000);
    });

    it('lets only CoC show the dashboard in a frame, also when the page is served from cache', async () => {
        const handler = createRequestHandler({
            routes: [],
            spaHtml: '<html></html>',
            spaETag: '"page"',
            store: { getProcessCount: async () => 0 } as never,
        });
        const cached = http.createServer(handler);
        await new Promise<void>(resolve => cached.listen(0, '127.0.0.1', () => resolve()));
        try {
            const url = `http://127.0.0.1:${(cached.address() as { port: number }).port}`;
            for (const [headers, status] of [[{}, 200], [{ 'if-none-match': '"page"' }, 304]] as const) {
                const res = await get(url + '/', headers);
                expect(res.status).toBe(status);
                expect(res.headers['content-security-policy']).toBe("frame-ancestors 'self'");
                expect(res.headers['x-frame-options']).toBe('SAMEORIGIN');
            }
        } finally {
            await new Promise<void>(resolve => cached.close(() => resolve()));
        }
    });

    it('leaves other files frameable, since previews may frame them from another port', async () => {
        const res = await get(baseUrl + '/logo.png');
        expect(res.headers['x-frame-options']).toBeUndefined();
        expect(res.headers['content-security-policy']).toBeUndefined();
    });
});

describe('sendAsset', () => {
    it('appends Accept-Encoding to an existing Vary header', async () => {
        const server = http.createServer((req, res) => {
            res.setHeader('Vary', 'Origin');
            void sendAsset(req, res, {
                identity: 'vary-test',
                body: Buffer.from('z'.repeat(4096)),
                contentType: 'text/plain',
                cacheControl: 'no-cache',
                cache: new CompressedAssetCache(),
            });
        });
        await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()));
        try {
            const res = await get(`http://127.0.0.1:${(server.address() as { port: number }).port}/`, { 'Accept-Encoding': 'gzip' });
            expect(res.headers['vary']).toBe('Origin, Accept-Encoding');
        } finally {
            await new Promise<void>(resolve => server.close(() => resolve()));
        }
    });
});
