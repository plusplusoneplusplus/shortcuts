import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { Code } from '@connectrpc/connect';
import type { ProcessStore } from '@plusplusoneplusplus/forge';
import { createCanvasUpdateNotifier } from '../../../src/server/canvas/canvas-update-notifier';
import * as fs from 'fs';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';
import { createRouter } from '../../../src/server/shared/router';
import { registerCanvasRoutes } from '../../../src/server/canvas/canvas-routes';
import { artifactFilesRpc, artifactsRoot, recordPath, rpcCode, rpcFailure } from '../../helpers/artifact-files-rpc';
import { CanvasStore } from '../../../src/server/canvas/canvas-store';
import type { Route } from '../../../src/server/types';
import type { ProcessWebSocketServer } from '../../../src/server/streaming/websocket';

const WS = 'route-workspace';

function request(handler: ReturnType<typeof createRouter>, method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> {
    return new Promise((resolve, reject) => {
        const server = http.createServer(handler);
        server.listen(0, '127.0.0.1', () => {
            const address = server.address();
            if (!address || typeof address === 'string') {
                server.close(() => reject(new Error('Server did not bind')));
                return;
            }
            const payload = body === undefined ? undefined : JSON.stringify(body);
            const req = http.request({
                hostname: '127.0.0.1',
                port: address.port,
                path,
                method,
                headers: payload ? {
                    'Content-Type': 'application/json',
                    'Content-Length': Buffer.byteLength(payload),
                } : undefined,
            }, (res) => {
                const chunks: Buffer[] = [];
                res.on('data', chunk => chunks.push(chunk));
                res.on('end', () => {
                    server.close(() => {
                        const text = Buffer.concat(chunks).toString('utf8');
                        resolve({ status: res.statusCode ?? 0, body: text ? JSON.parse(text) : undefined });
                    });
                });
            });
            req.on('error', error => server.close(() => reject(error)));
            if (payload) req.write(payload);
            req.end();
        });
    });
}

describe('canvas routes', () => {
    let dataDir: string;
    let store: CanvasStore;
    let handler: ReturnType<typeof createRouter>;
    let rpc: ReturnType<typeof artifactFilesRpc>;
    let broadcastProcessEvent: ReturnType<typeof vi.fn>;

    it('includes the persisted Kusto kind in route mutation SSE notifications', () => {
        const emitProcessEvent = vi.fn();
        const notifier = createCanvasUpdateNotifier({ processStore: { emitProcessEvent } as unknown as ProcessStore });
        const canvas = store.createCanvas({ workspaceId: WS, title: 'Query', type: 'kusto', content: '{}', processId: 'query-chat' });
        notifier.canvasUpdated(WS, canvas, 'user');
        expect(emitProcessEvent).toHaveBeenCalledWith('query-chat', {
            type: 'canvas-updated',
            canvasUpdate: { canvasId: canvas.id, title: 'Query', revision: canvas.revision, editor: 'user', canvasType: 'kusto' },
        });
    });

    beforeEach(() => {
        dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-canvas-routes-'));
        store = new CanvasStore(dataDir);
        broadcastProcessEvent = vi.fn();
        const routes: Route[] = [];
        rpc = artifactFilesRpc(registerCanvasRoutes(routes, dataDir, () => ({ broadcastProcessEvent } as unknown as ProcessWebSocketServer)));
        handler = createRouter({ routes, spaHtml: '' });
    });

    afterEach(() => {
        fs.rmSync(dataDir, { recursive: true, force: true });
    });

    it('lists canvases, optionally filtered by chat', async () => {
        store.createCanvas({ workspaceId: WS, title: 'A', content: 'a', processId: 'p1' });
        const b = store.createCanvas({ workspaceId: WS, title: 'B', content: 'b', processId: 'p2' });

        const all = await rpc.listFiles({ root: artifactsRoot(WS) });
        expect(all.files).toHaveLength(2);

        const filtered = await rpc.listFiles({ root: artifactsRoot(WS, 'p2') });
        expect(filtered.files.map(f => f.path)).toEqual([recordPath(WS, b.id)]);
        expect(filtered.files[0].document?.chatId).toBe('p2');
    });

    it('returns a full canvas record', async () => {
        const c = store.createCanvas({ workspaceId: WS, title: 'Doc', content: '# Body' });
        const got = await rpc.getFile({ root: artifactsRoot(), path: recordPath(WS, c.id) });
        expect(got.content).toBe('# Body');
        expect(got.file?.revision).toBe('1');
        expect(got.file?.name).toBe('Doc');
    });

    it('fails NotFound on a missing canvas and InvalidArgument on an invalid id', async () => {
        expect(await rpcCode(rpc.getFile({ root: artifactsRoot(), path: recordPath(WS, 'missing-000000') }))).toBe(Code.NotFound);
        expect(await rpcCode(rpc.getFile({ root: artifactsRoot(), path: recordPath(WS, '../escape') }))).toBe(Code.InvalidArgument);
    });

    it('saves user content with a revision check and broadcasts canvas-updated', async () => {
        const c = store.createCanvas({ workspaceId: WS, title: 'Doc', content: 'old', processId: 'p1' });

        const updated = await rpc.updateFile({
            root: artifactsRoot(), path: recordPath(WS, c.id), content: 'new', updateMask: { paths: ['content'] }, baseRevision: '1',
        });

        expect(updated.file?.revision).toBe('2');
        expect(updated.file?.document?.lastEditor).toBe('user');
        expect((await rpc.getFile({ root: artifactsRoot(), path: recordPath(WS, c.id) })).content).toBe('new');

        expect(broadcastProcessEvent).toHaveBeenCalledWith(expect.objectContaining({
            type: 'canvas-updated',
            workspaceId: WS,
            canvasId: c.id,
            processId: 'p1',
            revision: 2,
            editor: 'user',
        }));
    });

    it('fails Aborted with the current revision on a stale save', async () => {
        const c = store.createCanvas({ workspaceId: WS, title: 'Doc', content: 'v1' });
        store.updateCanvas(WS, c.id, { content: 'v2', editor: 'ai' });

        const failure = await rpcFailure(rpc.updateFile({
            root: artifactsRoot(), path: recordPath(WS, c.id), content: 'stale write', updateMask: { paths: ['content'] }, baseRevision: '1',
        }));

        expect(failure.code).toBe(Code.Aborted);
        expect(failure.rawMessage).toMatch(/revision 2/);
        expect((await rpc.getFile({ root: artifactsRoot(), path: recordPath(WS, c.id) })).content).toBe('v2');
        expect(broadcastProcessEvent).not.toHaveBeenCalled();
    });

    it('lists version snapshots and serves a single version', async () => {
        const c = store.createCanvas({ workspaceId: WS, title: 'Doc', content: 'v1' });
        store.updateCanvas(WS, c.id, { content: 'v2', editor: 'ai' });

        const list = await rpc.listFiles({ root: artifactsRoot(), path: recordPath(WS, c.id), versions: true });
        expect(list.files.map(f => f.revision)).toEqual(['2', '1']);

        const v1 = await rpc.getFile({ root: artifactsRoot(), path: recordPath(WS, c.id), revision: '1' });
        expect(v1.content).toBe('v1');
        expect(v1.file?.revision).toBe('1');

        expect(await rpcCode(rpc.getFile({ root: artifactsRoot(), path: recordPath(WS, c.id), revision: '9' }))).toBe(Code.NotFound);
    });

    it('404s extension routes for a non-extension canvas', async () => {
        const md = store.createCanvas({ workspaceId: WS, title: 'Doc', content: 'hi' });
        const ext = await request(handler, 'GET', `/api/workspaces/${WS}/canvases/${md.id}/extension`);
        expect(ext.status).toBe(404);

        const cap = await request(handler, 'POST', `/api/workspaces/${WS}/canvases/${md.id}/capabilities/x`, { params: {} });
        expect(cap.status).toBe(404);
    });

    it('rejects an empty save', async () => {
        const c = store.createCanvas({ workspaceId: WS, title: 'Doc', content: 'v1' });
        expect(await rpcCode(rpc.updateFile({ root: artifactsRoot(), path: recordPath(WS, c.id), updateMask: { paths: [] } })))
            .toBe(Code.InvalidArgument);
    });

    describe('excalidraw canvases inherit canvas features (AC-06)', () => {
        const scene = (boxId: string): string => JSON.stringify({
            type: 'excalidraw',
            elements: [{ id: boxId, type: 'rectangle', x: 0, y: 0, width: 100, height: 40 }],
            appState: {},
        });

        it('lists an excalidraw canvas filtered by chat', async () => {
            const diagram = store.createCanvas({ workspaceId: WS, title: 'Arch', content: scene('box1'), type: 'excalidraw', processId: 'p-diagram' });
            store.createCanvas({ workspaceId: WS, title: 'Notes', content: '# notes', processId: 'p-other' });

            const listed = await rpc.listFiles({ root: artifactsRoot(WS, 'p-diagram') });
            expect(listed.files).toHaveLength(1);
            expect(listed.files[0].path).toBe(recordPath(WS, diagram.id));
            expect(listed.files[0].document?.format).toBe('excalidraw');
        });

        it('versions and revision-checks an excalidraw canvas like any other', async () => {
            const c = store.createCanvas({ workspaceId: WS, title: 'Arch', content: scene('box1'), type: 'excalidraw' });
            const path = recordPath(WS, c.id);
            const save = (content: string) => rpc.updateFile({ root: artifactsRoot(), path, content, updateMask: { paths: ['content'] }, baseRevision: '1' });

            const second = await save(scene('box2'));
            expect(second.file?.revision).toBe('2');
            expect(second.file?.document?.format).toBe('excalidraw');

            const versions = await rpc.listFiles({ root: artifactsRoot(), path, versions: true });
            expect(versions.files.map(f => f.revision)).toEqual(['2', '1']);

            const v1 = await rpc.getFile({ root: artifactsRoot(), path, revision: '1' });
            expect(JSON.parse(v1.content).elements[0].id).toBe('box1');

            const stale = await rpcFailure(save(scene('box3')));
            expect(stale.code).toBe(Code.Aborted);
            expect(stale.rawMessage).toMatch(/revision 2/);
        });
    });
});
