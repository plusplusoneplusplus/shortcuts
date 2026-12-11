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

function request(handler: ReturnType<typeof createRouter>, method: string, url: string, body?: unknown): Promise<{ status: number; body: any }> {
    return new Promise((resolve, reject) => {
        const server = http.createServer(handler);
        server.listen(0, '127.0.0.1', () => {
            const address = server.address() as { port: number };
            const payload = body === undefined ? undefined : JSON.stringify(body);
            const req = http.request({
                hostname: '127.0.0.1', port: address.port, path: url, method,
                headers: payload ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : undefined,
            }, res => {
                const chunks: Buffer[] = [];
                res.on('data', chunk => chunks.push(chunk));
                res.on('end', () => server.close(() => {
                    const text = Buffer.concat(chunks).toString('utf8');
                    resolve({ status: res.statusCode ?? 0, body: text ? JSON.parse(text) : undefined });
                }));
            });
            req.on('error', error => server.close(() => reject(error)));
            if (payload) req.write(payload);
            req.end();
        });
    });
}

describe('artifact routes', () => {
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

    it('lists only artifacts, with their kind, filtered by chat', async () => {
        const svg = store.createCanvas({ workspaceId: WS, title: 'Logo', type: 'code', language: 'svg', content: '<svg/>', processId: 'p1' });
        store.createCanvas({ workspaceId: WS, title: 'Doc', content: 'a', processId: 'p2' });
        store.createCanvas({ workspaceId: WS, title: 'Query', type: 'kusto', content: '{}', processId: 'p1' });

        const all = await request(handler, 'GET', `/api/workspaces/${WS}/artifacts`);
        expect(all.status).toBe(200);
        expect(all.body.artifacts.map((a: { kind: string }) => a.kind).sort()).toEqual(['markdown', 'svg']);
        expect(all.body.artifacts.every((a: object) => !('type' in a) && !('content' in a))).toBe(true);

        const filtered = await request(handler, 'GET', `/api/workspaces/${WS}/artifacts?processId=p1`);
        expect(filtered.body.artifacts).toEqual([expect.objectContaining({ id: svg.id, kind: 'svg' })]);

        const canvases = await request(handler, 'GET', `/api/workspaces/${WS}/canvases`);
        expect(canvases.body.canvases).toHaveLength(3);
    });

    it('reads and saves an artifact, and the canvases scope still serves it', async () => {
        const doc = store.createCanvas({ workspaceId: WS, title: 'Doc', content: 'a' });

        const read = await request(handler, 'GET', `/api/workspaces/${WS}/artifacts/${doc.id}`);
        expect(read.status).toBe(200);
        expect(read.body.artifact).toMatchObject({ id: doc.id, kind: 'markdown', content: 'a', revision: 1 });

        const saved = await request(handler, 'PUT', `/api/workspaces/${WS}/artifacts/${doc.id}`, { content: 'b', expectedRevision: 1 });
        expect(saved.status).toBe(200);
        expect(saved.body.artifact).toMatchObject({ content: 'b', revision: 2, lastEditor: 'user' });

        const conflict = await request(handler, 'PUT', `/api/workspaces/${WS}/artifacts/${doc.id}`, { content: 'c', expectedRevision: 1 });
        expect(conflict.status).toBe(409);
        expect(conflict.body).toMatchObject({ error: 'revision-conflict', currentRevision: 2, artifact: { content: 'b', kind: 'markdown' } });

        const legacy = await request(handler, 'GET', `/api/workspaces/${WS}/canvases/${doc.id}`);
        expect(legacy.body.canvas).toMatchObject({ type: 'markdown', content: 'b' });
    });

    it('serves artifact versions and comments', async () => {
        const doc = store.createCanvas({ workspaceId: WS, title: 'Doc', content: 'a' });
        store.updateCanvas(WS, doc.id, { content: 'b', editor: 'ai' });
        const base = `/api/workspaces/${WS}/artifacts/${doc.id}`;

        expect((await request(handler, 'GET', `${base}/versions`)).body.versions.map((v: { revision: number }) => v.revision)).toEqual([2, 1]);
        expect((await request(handler, 'GET', `${base}/versions/1`)).body.version.content).toBe('a');

        const added = await request(handler, 'POST', `${base}/comments`, { anchorText: 'b', body: 'why?' });
        expect(added.status).toBe(201);
        const id = added.body.comment.id;
        expect((await request(handler, 'PATCH', `${base}/comments/${id}`, { status: 'resolved' })).body.comment.status).toBe('resolved');
        expect((await request(handler, 'GET', `${base}/comments?status=resolved`)).body.comments).toHaveLength(1);
        expect((await request(handler, 'DELETE', `${base}/comments/${id}`)).status).toBe(200);
    });

    it('404s Canvas records and unknown ids on every artifact route', async () => {
        const query = store.createCanvas({ workspaceId: WS, title: 'Query', type: 'kusto', content: '{}' });
        for (const id of [query.id, 'missing-1234']) {
            const base = `/api/workspaces/${WS}/artifacts/${id}`;
            for (const [method, url, body] of [
                ['GET', base], ['PUT', base, { content: 'x' }], ['GET', `${base}/versions`], ['GET', `${base}/versions/1`],
                ['GET', `${base}/comments`], ['POST', `${base}/comments`, { anchorText: 'a', body: 'b' }],
            ] as const) {
                const response = await request(handler, method, url, body);
                expect(response.status, `${method} ${url}`).toBe(404);
                expect(response.body.error).toBe('Artifact not found');
            }
        }
        expect(store.getCanvas(WS, query.id)?.content).toBe('{}');
        expect((await request(handler, 'GET', `/api/workspaces/${WS}/canvases/${query.id}`)).status).toBe(200);
    });

    it('rejects an invalid id', async () => {
        expect((await request(handler, 'GET', `/api/workspaces/${WS}/artifacts/BAD..ID`)).status).toBe(400);
    });
});
