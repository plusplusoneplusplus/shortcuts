import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Code } from '@connectrpc/connect';
import { DocumentKind } from '@plusplusoneplusplus/coc-api';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import { createRouter } from '../../../src/server/shared/router';
import { registerCanvasRoutes } from '../../../src/server/canvas/canvas-routes';
import { artifactFilesRpc, artifactsRoot, recordPath, rpcCode, rpcFailure } from '../../helpers/artifact-files-rpc';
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
    let rpc: ReturnType<typeof artifactFilesRpc>;

    beforeEach(() => {
        dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-artifact-routes-'));
        store = new CanvasStore(dataDir);
        const routes: Route[] = [];
        rpc = artifactFilesRpc(registerCanvasRoutes(routes, dataDir));
        handler = createRouter({ routes, spaHtml: '' });
    });
    afterEach(() => fs.rmSync(dataDir, { recursive: true, force: true }));

    it('lists only artifacts, with their format, filtered by chat; canvases list apart', async () => {
        const svg = store.createCanvas({ workspaceId: WS, title: 'Logo', type: 'code', language: 'svg', content: '<svg/>', processId: 'p1' });
        store.createCanvas({ workspaceId: WS, title: 'Doc', content: 'a', processId: 'p2' });
        const query = store.createCanvas({ workspaceId: WS, title: 'Query', type: 'kusto', content: '{}', processId: 'p1' });

        const all = await rpc.listFiles({ root: artifactsRoot(WS) });
        expect(all.files.map(f => f.document?.format).sort()).toEqual(['markdown', 'svg']);
        expect(all.files.every(f => f.document?.kind === DocumentKind.ARTIFACT)).toBe(true);

        const filtered = await rpc.listFiles({ root: artifactsRoot(WS, 'p1') });
        expect(filtered.files.map(f => [f.path, f.document?.format])).toEqual([[recordPath(WS, svg.id), 'svg']]);

        const canvases = await rpc.listFiles({ root: artifactsRoot(WS), canvases: true });
        expect(canvases.files.map(f => [f.path, f.document?.kind])).toEqual([[recordPath(WS, query.id), DocumentKind.CANVAS]]);
    });

    it('reads and saves an artifact', async () => {
        const doc = store.createCanvas({ workspaceId: WS, title: 'Doc', content: 'a' });
        const path = recordPath(WS, doc.id);

        const read = await rpc.getFile({ root: artifactsRoot(), path });
        expect(read.content).toBe('a');
        expect(read.file).toMatchObject({ path, name: 'Doc', revision: '1', document: { kind: DocumentKind.ARTIFACT, format: 'markdown' } });

        const save = (content: string) => rpc.updateFile({ root: artifactsRoot(), path, content, updateMask: { paths: ['content'] }, baseRevision: '1' });
        const saved = await save('b');
        expect(saved.file).toMatchObject({ revision: '2', document: { lastEditor: 'user' } });

        const conflict = await rpcFailure(save('c'));
        expect(conflict.code).toBe(Code.Aborted);
        expect(conflict.rawMessage).toMatch(/revision 2/);
        expect((await rpc.getFile({ root: artifactsRoot(), path })).content).toBe('b');
    });

    it('serves artifact versions', async () => {
        const doc = store.createCanvas({ workspaceId: WS, title: 'Doc', content: 'a' });
        store.updateCanvas(WS, doc.id, { content: 'b', editor: 'ai' });
        const path = recordPath(WS, doc.id);

        expect((await rpc.listFiles({ root: artifactsRoot(), path, versions: true })).files.map(f => f.revision)).toEqual(['2', '1']);
        expect((await rpc.getFile({ root: artifactsRoot(), path, revision: '1' })).content).toBe('a');
    });

    it('tells Canvas records from artifacts, and fails NotFound for unknown ids', async () => {
        const query = store.createCanvas({ workspaceId: WS, title: 'Query', type: 'kusto', content: '{}' });
        const read = await rpc.getFile({ root: artifactsRoot(), path: recordPath(WS, query.id) });
        expect(read.file?.document).toMatchObject({ kind: DocumentKind.CANVAS, format: 'kusto' });
        expect(read.content).toBe('{}');
        expect(await rpcCode(rpc.getFile({ root: artifactsRoot(), path: recordPath(WS, 'missing-1234') }))).toBe(Code.NotFound);
    });

    it('rejects an invalid id', async () => {
        expect(await rpcCode(rpc.getFile({ root: artifactsRoot(), path: recordPath(WS, 'BAD..ID') }))).toBe(Code.InvalidArgument);
    });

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

    it('keeps image content read-only over UpdateFile but allows renaming', async () => {
        const image = store.createCanvas({ workspaceId: WS, title: 'Shot', type: 'image', mimeType: 'image/png', content: 'AA==' });
        const path = recordPath(WS, image.id);
        const rejected = await rpcFailure(rpc.updateFile({ root: artifactsRoot(), path, content: 'BB==', updateMask: { paths: ['content'] } }));
        expect(rejected.code).toBe(Code.FailedPrecondition);
        expect(rejected.rawMessage).toMatch(/read-only/);
        const renamed = await rpc.updateFile({ root: artifactsRoot(), path, file: { name: 'Screenshot' }, updateMask: { paths: ['name'] } });
        expect(renamed.file?.name).toBe('Screenshot');
        expect(store.getCanvas(WS, image.id)).toMatchObject({ title: 'Screenshot', content: 'AA==' });
    });

    it('rejects images without a supported MIME type', () => {
        expect(() => store.createCanvas({ workspaceId: WS, title: 'X', type: 'image', mimeType: 'image/bmp', content: 'AA==' })).toThrow(/Unsupported image type/);
    });
});
