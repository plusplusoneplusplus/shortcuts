import { describe, it, expect, afterEach, vi } from 'vitest';
import { Code } from '@connectrpc/connect';
import { DocumentKind, parseDocumentId, type File } from '@plusplusoneplusplus/coc-api';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { registerCanvasRoutes } from '../../../src/server/canvas/canvas-routes';
import { artifactFilesRpc, artifactsRoot, rpcCode, rpcFailure } from '../../helpers/artifact-files-rpc';
import { CanvasStore } from '../../../src/server/canvas/canvas-store';
import type { Route } from '../../../src/server/types';
import type { ProcessWebSocketServer } from '../../../src/server/streaming/websocket';
import { parseKustoState } from '../../../src/server/canvas/kusto-state';

const WS = 'create-route-ws';

function build(kustoEnabled: boolean) {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-create-route-'));
    const store = new CanvasStore(dataDir);
    const broadcastProcessEvent = vi.fn();
    const routes: Route[] = [];
    const rpc = artifactFilesRpc(registerCanvasRoutes(
        routes,
        dataDir,
        () => ({ broadcastProcessEvent } as unknown as ProcessWebSocketServer),
        undefined,
        () => kustoEnabled,
    ));
    return { dataDir, store, rpc, broadcastProcessEvent };
}

const blankContent = JSON.stringify({ query: '', clusterUrl: 'https://c.kusto.windows.net', database: 'DB', columns: [], rows: [], truncated: false });

describe('CreateFile on an artifacts root (manual Kusto create, AC-07)', () => {
    let ctx: ReturnType<typeof build>;
    afterEach(() => {
        if (ctx) fs.rmSync(ctx.dataDir, { recursive: true, force: true });
    });

    const idOf = (file: File | undefined) => parseDocumentId(file!.path)!.artifactId;

    it('fails FailedPrecondition when the Kusto feature is disabled (AC-08)', async () => {
        ctx = build(false);
        const failure = await rpcFailure(ctx.rpc.createFile({ root: artifactsRoot(WS), format: 'kusto', name: 'Kusto Query', content: blankContent }));
        expect(failure.code).toBe(Code.FailedPrecondition);
        expect(failure.rawMessage).toMatch(/turned off/);
    });

    it('creates a Kusto canvas and persists the seeded content', async () => {
        ctx = build(true);
        const created = await ctx.rpc.createFile({ root: artifactsRoot(WS, 'proc-1'), format: 'kusto', name: 'Kusto Query', content: blankContent });
        expect(created.file?.document?.format).toBe('kusto');
        expect(created.file?.document?.kind).toBe(DocumentKind.CANVAS);
        expect(created.file?.document?.chatId).toBe('proc-1');
        const { content } = await ctx.rpc.getFile({ root: artifactsRoot(), path: created.file!.path });
        const state = parseKustoState(content);
        expect(state.clusterUrl).toBe('https://c.kusto.windows.net');
        expect(state.database).toBe('DB');
        // Round-trips through the store.
        expect(ctx.store.getCanvas(WS, idOf(created.file))?.type).toBe('kusto');
        expect(ctx.broadcastProcessEvent).toHaveBeenCalled();
    });

    it('defaults the name to "Kusto Query" when none is provided', async () => {
        ctx = build(true);
        const created = await ctx.rpc.createFile({ root: artifactsRoot(WS), format: 'kusto', content: blankContent });
        expect(created.file?.name).toBe('Kusto Query');
    });

    it('fails InvalidArgument for a format other than Markdown or Kusto', async () => {
        ctx = build(true);
        expect(await rpcCode(ctx.rpc.createFile({ root: artifactsRoot(WS), format: 'html', name: 'page', content: '<p>hi</p>' })))
            .toBe(Code.InvalidArgument);
    });

    it('creates an empty Markdown artifact for the panel\'s New Artifact, with Kusto on or off', async () => {
        for (const kusto of [false, true]) {
            ctx = build(kusto);
            const created = await ctx.rpc.createFile({ root: artifactsRoot(WS, 'proc-1'), format: 'markdown', name: 'Untitled artifact', content: '' });
            expect(created.file?.document?.format).toBe('markdown');
            expect(created.file?.document?.kind).toBe(DocumentKind.ARTIFACT);
            expect(created.file?.document?.chatId).toBe('proc-1');
            expect(ctx.store.getCanvas(WS, idOf(created.file))?.type).toBe('markdown');
            fs.rmSync(ctx.dataDir, { recursive: true, force: true });
        }
    });
});
