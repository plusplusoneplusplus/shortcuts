/**
 * Canvas update fanout — exactly one event per channel, per successful mutation.
 *
 * A canvas change has to reach two independent realtime channels: a
 * `canvas-updated` WebSocket event (other dashboard tabs) and a ProcessStore/SSE
 * event (the chat timeline and chat-side canvas panel). Before the mutation
 * service, the user-save route open-coded only the WebSocket half, so a manual
 * edit refreshed other tabs but never the process timeline — while create,
 * capability and Kusto mutations emitted both.
 *
 * These tests pin BOTH halves for every mutation type, and pin the counts, so
 * neither a dropped channel nor a double-emitted one can come back unnoticed.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { Code } from '@connectrpc/connect';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { registerCanvasRoutes } from '../../../src/server/canvas/canvas-routes';
import { artifactFilesRpc, artifactsRoot, recordPath, rpcCode } from '../../helpers/artifact-files-rpc';
import { CanvasMutationService } from '../../../src/server/canvas/canvas-mutation-service';
import { CanvasStore } from '../../../src/server/canvas/canvas-store';
import { createCanvasUpdateNotifier } from '../../../src/server/canvas/canvas-update-notifier';
import { artifactsFrontRegistration } from '../../../src/server/canvas/front-registration';
import type { Route } from '../../../src/server/types';
import type { ProcessWebSocketServer } from '../../../src/server/streaming/websocket';
import type { ProcessStore } from '@plusplusoneplusplus/forge';
import { parseDocumentId } from '@plusplusoneplusplus/coc-api';

const WS = 'fanout-workspace';
const PROC = 'proc-fanout';

describe('canvas update fanout', () => {
    let dataDir: string;
    let store: CanvasStore;
    let rpc: ReturnType<typeof artifactFilesRpc>;
    let broadcastProcessEvent: ReturnType<typeof vi.fn>;
    let emitProcessEvent: ReturnType<typeof vi.fn>;

    /** WebSocket `canvas-updated` events seen for a given canvas. */
    const wsEvents = (canvasId: string) =>
        broadcastProcessEvent.mock.calls
            .map(call => call[0])
            .filter(event => event?.type === 'canvas-updated' && event.canvasId === canvasId);

    /** ProcessStore/SSE `canvas-updated` events seen for a given canvas. */
    const sseEvents = (canvasId: string) =>
        emitProcessEvent.mock.calls
            .map(call => call[1])
            .filter(event => event?.type === 'canvas-updated' && event.canvasUpdate?.canvasId === canvasId);

    /** A user save of content 'b'. */
    const save = (canvasId: string, baseRevision = '') => rpc.updateFile({
        root: artifactsRoot(), path: recordPath(WS, canvasId), content: 'b', updateMask: { paths: ['content'] }, baseRevision,
    });

    beforeEach(() => {
        dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-canvas-fanout-'));
        store = new CanvasStore(dataDir);
        broadcastProcessEvent = vi.fn();
        emitProcessEvent = vi.fn();
        const processStore = { emitProcessEvent } as unknown as ProcessStore;
        const routes: Route[] = [];
        rpc = artifactFilesRpc(registerCanvasRoutes(
            routes,
            dataDir,
            () => ({ broadcastProcessEvent } as unknown as ProcessWebSocketServer),
            processStore,
            () => true,
            undefined,
            () => true,
        ));
    });

    afterEach(() => {
        fs.rmSync(dataDir, { recursive: true, force: true });
    });

    it('forwards refresh-only reload intent to both realtime channels exactly once', () => {
        const canvas = store.createCanvas({ workspaceId: WS, title: 'Board', type: 'copilot-extension', content: '{}', processId: PROC });
        const notifier = createCanvasUpdateNotifier({
            processStore: { emitProcessEvent } as unknown as ProcessStore,
            getWsServer: () => ({ broadcastProcessEvent }) as unknown as ProcessWebSocketServer,
        });
        notifier.canvasUpdated(WS, canvas, 'ai', { refreshOnly: true });
        expect(wsEvents(canvas.id)).toHaveLength(1);
        expect(wsEvents(canvas.id)[0]).toMatchObject({ refreshOnly: true, workspaceId: WS, canvasId: canvas.id });
        expect(sseEvents(canvas.id)).toHaveLength(1);
        expect(sseEvents(canvas.id)[0].canvasUpdate).toMatchObject({ refreshOnly: true, canvasId: canvas.id });
        expect(emitProcessEvent).toHaveBeenCalledWith(PROC, expect.anything());
        notifier.canvasUpdated(WS, canvas, 'ai');
        expect(wsEvents(canvas.id)[1]).not.toHaveProperty('refreshOnly');
        expect(sseEvents(canvas.id)[1].canvasUpdate).not.toHaveProperty('refreshOnly');
    });

    /**
     * The regression the mutation service was extracted for: a user save used to
     * emit only the WebSocket half, so the chat timeline never learned the
     * canvas changed.
     */
    it('regression: a user save emits BOTH the WebSocket and the process/SSE update', async () => {
        const canvas = store.createCanvas({ workspaceId: WS, title: 'Doc', content: 'a', processId: PROC });

        const saved = await save(canvas.id, String(canvas.revision));

        expect(wsEvents(canvas.id)).toHaveLength(1);
        expect(wsEvents(canvas.id)[0]).toMatchObject({
            workspaceId: WS,
            processId: PROC,
            editor: 'user',
            revision: Number(saved.file?.revision),
        });
        expect(sseEvents(canvas.id)).toHaveLength(1);
    });

    it('emits both channels exactly once for a manual Kusto create', async () => {
        const created = await rpc.createFile({
            root: artifactsRoot(WS, PROC), format: 'kusto', name: 'Q', content: '{"query":"T | take 1"}',
        });

        expect(created.file?.document?.format).toBe('kusto');
        const canvasId = parseDocumentId(created.file!.path)!.artifactId;
        expect(wsEvents(canvasId)).toHaveLength(1);
        expect(sseEvents(canvasId)).toHaveLength(1);
    });

    it('stays silent on a failed mutation — no channel announces a change that did not happen', async () => {
        const canvas = store.createCanvas({ workspaceId: WS, title: 'Doc', content: 'a', processId: PROC });

        expect(await rpcCode(save(canvas.id, String(canvas.revision - 1)))).toBe(Code.Aborted);
        expect(await rpcCode(save('canvas-does-not-exist'))).toBe(Code.NotFound);

        expect(wsEvents(canvas.id)).toHaveLength(0);
        expect(emitProcessEvent).not.toHaveBeenCalled();
    });

    /**
     * A canvas with no owning process has no timeline to notify. That is the one
     * case where a channel is legitimately silent — the WebSocket half must
     * still fire, so other tabs refresh.
     */
    it('skips only the process/SSE half for a canvas with no processId', async () => {
        const canvas = store.createCanvas({ workspaceId: WS, title: 'Loose', content: 'a' });

        await save(canvas.id, String(canvas.revision));

        expect(wsEvents(canvas.id)).toHaveLength(1);
        expect(emitProcessEvent).not.toHaveBeenCalled();
    });

    it('a save that coc-server made reaches both channels once', async () => {
        const canvas = store.createCanvas({ workspaceId: WS, processId: PROC, type: 'markdown', title: 'T', content: 'a' });
        const { events } = artifactsFrontRegistration({ canvases: new CanvasMutationService({
            store, notifier: createCanvasUpdateNotifier({
                getWsServer: () => ({ broadcastProcessEvent }) as unknown as ProcessWebSocketServer,
                processStore: { emitProcessEvent } as unknown as ProcessStore,
            }),
        }) });
        await events!['artifact-saved'].handle({ repoId: WS, artifactId: canvas.id });
        await events!['artifact-saved'].handle({ repoId: WS, artifactId: 'gone' });
        expect(wsEvents(canvas.id)).toEqual([expect.objectContaining({ editor: 'user', revision: 1 })]);
        expect(sseEvents(canvas.id)).toHaveLength(1);
    });
});
