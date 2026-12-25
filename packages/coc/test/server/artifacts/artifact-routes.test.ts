import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import { createRouter } from '../../../src/server/shared/router';
import { registerCanvasRoutes } from '../../../src/server/canvas/canvas-routes';
import { CanvasStore } from '../../../src/server/canvas/canvas-store';
import type { Route } from '../../../src/server/types';

const WS = 'ws';

function request(handler: ReturnType<typeof createRouter>, method: string, url: string, body?: unknown, extraHeaders?: Record<string, string>): Promise<{ status: number; body: any; raw: Buffer; headers: http.IncomingHttpHeaders }> {
    return new Promise((resolve, reject) => {
        const server = http.createServer(handler);
        server.listen(0, '127.0.0.1', () => {
            const address = server.address() as { port: number };
            const payload = body === undefined ? undefined : JSON.stringify(body);
            const req = http.request({
                hostname: '127.0.0.1', port: address.port, path: url, method,
                headers: { ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {}), ...extraHeaders },
            }, res => {
                const chunks: Buffer[] = [];
                res.on('data', chunk => chunks.push(chunk));
                res.on('end', () => server.close(() => {
                    const raw = Buffer.concat(chunks);
                    const json = String(res.headers['content-type'] ?? '').startsWith('application/json') && raw.length > 0;
                    resolve({ status: res.statusCode ?? 0, body: json ? JSON.parse(raw.toString('utf8')) : undefined, raw, headers: res.headers });
                }));
            });
            req.on('error', error => server.close(() => reject(error)));
            if (payload) req.write(payload);
            req.end();
        });
    });
}

describe('artifact records', () => {
    let dataDir: string;
    let store: CanvasStore;
    let handler: ReturnType<typeof createRouter>;

    beforeEach(() => {
        dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-artifact-routes-'));
        store = new CanvasStore(dataDir);
        const routes: Route[] = [];
        registerCanvasRoutes(routes, dataDir);
        handler = createRouter({ routes, spaHtml: '' });
    });
    afterEach(() => fs.rmSync(dataDir, { recursive: true, force: true }));

    describe('raw', () => {
        const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');

        it('serves an image as decoded bytes with its MIME type', async () => {
            const image = store.createCanvas({ workspaceId: WS, title: 'Shot', type: 'image', mimeType: 'image/png', content: PNG.toString('base64') });
            const response = await request(handler, 'GET', `/api/raw?root=artifact&id=${WS}&name=${image.id}`);
            expect(response.status).toBe(200);
            expect(response.headers['content-type']).toBe('image/png');
            expect(response.headers['x-content-type-options']).toBe('nosniff');
            expect(response.headers['content-security-policy']).toBeUndefined();
            expect(response.raw.equals(PNG)).toBe(true);
        });

        it('serves an image thumbnail with a revision ETag, and 304 when it still matches', async () => {
            const image = store.createCanvas({ workspaceId: WS, title: 'Shot', type: 'image', mimeType: 'image/png', content: PNG.toString('base64') });
            const url = `/api/raw?root=artifact&id=${WS}&name=${image.id}&thumb=1`;
            const first = await request(handler, 'GET', url);
            expect(first.status).toBe(200);
            expect(first.headers['content-type']).toBe('image/png');
            expect(first.headers.etag).toBe('"r1"');
            expect(first.headers['cache-control']).toBe('private, no-cache');
            expect((await request(handler, 'GET', url, undefined, { 'If-None-Match': '"r1"' })).status).toBe(304);
            store.updateCanvas(WS, image.id, { content: PNG.toString('base64'), editor: 'ai' });
            const next = await request(handler, 'GET', url, undefined, { 'If-None-Match': '"r1"' });
            expect([next.status, next.headers.etag]).toEqual([200, '"r2"']);
        });

        it('refuses a thumbnail of an image over 2 MB, and of anything but an image', async () => {
            const big = store.createCanvas({ workspaceId: WS, title: 'Big', type: 'image', mimeType: 'image/png', content: Buffer.alloc(2 * 1024 * 1024 + 1).toString('base64') });
            expect((await request(handler, 'GET', `/api/raw?root=artifact&id=${WS}&name=${big.id}&thumb=1`)).status).toBe(413);
            expect((await request(handler, 'GET', `/api/raw?root=artifact&id=${WS}&name=${big.id}`)).status).toBe(200);
            const doc = store.createCanvas({ workspaceId: WS, title: 'Doc', content: 'a' });
            expect((await request(handler, 'GET', `/api/raw?root=artifact&id=${WS}&name=${doc.id}&thumb=1`)).status).toBe(404);
        });

        it('serves HTML and SVG under a sandbox CSP that blocks the network', async () => {
            const page = store.createCanvas({ workspaceId: WS, title: 'Page', type: 'html', content: '<p>hi</p><script>1</script>' });
            const svg = store.createCanvas({ workspaceId: WS, title: 'Logo', type: 'code', language: 'svg', content: '<svg/>' });
            for (const [record, type] of [[page, 'text/html; charset=utf-8'], [svg, 'image/svg+xml; charset=utf-8']] as const) {
                const response = await request(handler, 'GET', `/api/raw?root=artifact&id=${WS}&name=${record.id}`);
                expect(response.status).toBe(200);
                expect(response.headers['content-type']).toBe(type);
                const csp = String(response.headers['content-security-policy']);
                expect(csp).toContain('sandbox allow-scripts');
                expect(csp).not.toContain('allow-same-origin');
                expect(csp).toContain("default-src 'none'");
                expect(response.raw.toString('utf8')).toBe(record.content);
            }
        });

        it('adds an attachment filename with ?download=1', async () => {
            const doc = store.createCanvas({ workspaceId: WS, title: 'Doc', content: '# a' });
            const image = store.createCanvas({ workspaceId: WS, title: 'Shot', type: 'image', mimeType: 'image/png', content: PNG.toString('base64') });
            const docResponse = await request(handler, 'GET', `/api/raw?root=artifact&id=${WS}&name=${doc.id}&download=1`);
            expect(docResponse.headers['content-disposition']).toBe(`attachment; filename="${doc.id}.md"`);
            const imageResponse = await request(handler, 'GET', `/api/raw?root=artifact&id=${WS}&name=${image.id}&download=1`);
            expect(imageResponse.headers['content-disposition']).toBe(`attachment; filename="${image.id}.png"`);
            expect((await request(handler, 'GET', `/api/raw?root=artifact&id=${WS}&name=${doc.id}`)).headers['content-disposition']).toBeUndefined();
        });

        it('404s Canvas records and unknown ids, 400s invalid ids', async () => {
            const query = store.createCanvas({ workspaceId: WS, title: 'Query', type: 'kusto', content: '{}' });
            for (const id of [query.id, 'missing-1234']) {
                const response = await request(handler, 'GET', `/api/raw?root=artifact&id=${WS}&name=${id}`);
                expect(response.status).toBe(404);
                expect(response.body.error).toBe('Artifact not found');
            }
            expect((await request(handler, 'GET', `/api/raw?root=artifact&id=${WS}&name=BAD..ID`)).status).toBe(400);
        });
    });
});
