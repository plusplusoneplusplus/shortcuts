/**
 * Canvas update fanout: a changed canvas reaches the dashboards (a `canvas-updated`
 * WebSocket event) and its chat (a ProcessStore/SSE event), each exactly once.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { CanvasSaves } from '../../../src/server/canvas/canvas-saves';
import { CanvasStore } from '../../../src/server/canvas/canvas-store';
import { createCanvasUpdateNotifier } from '../../../src/server/canvas/canvas-update-notifier';
import { artifactsFrontRegistration } from '../../../src/server/canvas/front-registration';
import type { ProcessWebSocketServer } from '../../../src/server/streaming/websocket';
import type { ProcessStore } from '@plusplusoneplusplus/forge';

const WS = 'fanout-workspace';
const PROC = 'proc-fanout';

describe('canvas update fanout', () => {
    let dataDir: string;
    let store: CanvasStore;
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

    const notifier = () => createCanvasUpdateNotifier({
        processStore: { emitProcessEvent } as unknown as ProcessStore,
        getWsServer: () => ({ broadcastProcessEvent }) as unknown as ProcessWebSocketServer,
    });
    const saves = () => new CanvasSaves({ store, notifier: notifier() });

    beforeEach(() => {
        dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-canvas-fanout-'));
        store = new CanvasStore(dataDir);
        broadcastProcessEvent = vi.fn();
        emitProcessEvent = vi.fn();
    });

    afterEach(() => {
        fs.rmSync(dataDir, { recursive: true, force: true });
    });

    it('forwards refresh-only reload intent to both realtime channels exactly once', () => {
        const canvas = store.createCanvas({ workspaceId: WS, title: 'Board', type: 'copilot-extension', content: '{}', processId: PROC });
        notifier().canvasUpdated(WS, canvas, 'ai', { refreshOnly: true });
        expect(wsEvents(canvas.id)).toHaveLength(1);
        expect(wsEvents(canvas.id)[0]).toMatchObject({ refreshOnly: true, workspaceId: WS, canvasId: canvas.id });
        expect(sseEvents(canvas.id)).toHaveLength(1);
        expect(sseEvents(canvas.id)[0].canvasUpdate).toMatchObject({ refreshOnly: true, canvasId: canvas.id });
        expect(emitProcessEvent).toHaveBeenCalledWith(PROC, expect.anything());
        notifier().canvasUpdated(WS, canvas, 'ai');
        expect(wsEvents(canvas.id)[1]).not.toHaveProperty('refreshOnly');
        expect(sseEvents(canvas.id)[1].canvasUpdate).not.toHaveProperty('refreshOnly');
    });

    it('tells the chat the kind of a Kusto canvas', () => {
        const canvas = store.createCanvas({ workspaceId: WS, title: 'Query', type: 'kusto', content: '{}', processId: 'query-chat' });
        notifier().canvasUpdated(WS, canvas, 'user');
        expect(emitProcessEvent).toHaveBeenCalledWith('query-chat', {
            type: 'canvas-updated',
            canvasUpdate: { canvasId: canvas.id, title: 'Query', revision: canvas.revision, editor: 'user', canvasType: 'kusto' },
        });
    });

    it('announces a record without a chat to the dashboards only', () => {
        const canvas = store.createCanvas({ workspaceId: WS, title: 'Loose', content: 'a' });
        saves().announceSaved(WS, canvas.id);
        expect(wsEvents(canvas.id)).toHaveLength(1);
        expect(emitProcessEvent).not.toHaveBeenCalled();
    });

    it('a save that coc-server made reaches both channels once', async () => {
        const canvas = store.createCanvas({ workspaceId: WS, processId: PROC, type: 'markdown', title: 'T', content: 'a' });
        const { events } = artifactsFrontRegistration({ canvases: saves() });
        await events!['artifact-saved'].handle({ repoId: WS, artifactId: canvas.id });
        await events!['artifact-saved'].handle({ repoId: WS, artifactId: 'gone' });
        expect(wsEvents(canvas.id)).toEqual([expect.objectContaining({ workspaceId: WS, processId: PROC, editor: 'user', revision: 1 })]);
        expect(sseEvents(canvas.id)).toHaveLength(1);
    });
});
