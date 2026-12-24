import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { Code } from '@connectrpc/connect';
import type { ProcessStore } from '@plusplusoneplusplus/forge';
import { createCanvasUpdateNotifier } from '../../../src/server/canvas/canvas-update-notifier';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { registerCanvasRoutes } from '../../../src/server/canvas/canvas-routes';
import { artifactFilesRpc, artifactsRoot, recordPath, rpcCode, rpcFailure } from '../../helpers/artifact-files-rpc';
import { CanvasStore } from '../../../src/server/canvas/canvas-store';
import type { Route } from '../../../src/server/types';
import type { ProcessWebSocketServer } from '../../../src/server/streaming/websocket';

const WS = 'route-workspace';

describe('canvas routes', () => {
    let dataDir: string;
    let store: CanvasStore;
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
    });

    afterEach(() => {
        fs.rmSync(dataDir, { recursive: true, force: true });
    });

    it('fails NotFound on a missing canvas and InvalidArgument on an invalid id', async () => {
        expect(await rpcCode(rpc.getFile({ root: artifactsRoot(), path: recordPath(WS, 'missing-000000') }))).toBe(Code.NotFound);
        expect(await rpcCode(rpc.getFile({ root: artifactsRoot(), path: recordPath(WS, '../escape') }))).toBe(Code.InvalidArgument);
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
