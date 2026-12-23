/**
 * Canvas extensions run by coc-server (COC_STORE_OWNER_CANVAS_EXTENSIONS=server)
 * must do what they do when Node runs them: the suite of the Node host runs
 * against a coc-server, then a whole server opens a saved canvas with either
 * owner. Runs with COC_CONFORMANCE_TARGET=rust-front.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { FileService, RootKind, createCocClient, createCocTransport, recordDocumentId } from '@plusplusoneplusplus/coc-api';
import { SqliteProcessStore } from '@plusplusoneplusplus/forge';
import { CanvasStore } from '../../src/server/canvas/canvas-store';
import { createFrontExtensionChild } from '../../src/server/canvas-extensions/front-extension-host';
import { canvasExtensionHostSuite } from '../server/canvas-extensions/extension-host-suite';
import { rpcAddRepo, rustFrontUnavailable, startFrontBesideStandIn, startRustFront, type StandInFront } from './targets';

const selected = (process.env.COC_CONFORMANCE_TARGET ?? '').split(',').map(n => n.trim().toLowerCase()).includes('rust-front');
const why = !selected ? 'COC_CONFORMANCE_TARGET does not include rust-front' : rustFrontUnavailable();
const COUNTER = path.resolve('test/fixtures/canvas-extensions/minimal/extension.mjs');

describe.skipIf(why !== undefined)(`Rust front canvas extensions${why ? ` [skipped: ${why}]` : ''}`, () => {
    describe('beside a stand-in for Node', () => {
        let front: StandInFront;
        beforeAll(async () => { front = await startFrontBesideStandIn({ COC_STORE_OWNER_CANVAS_EXTENSIONS: 'server' }); }, 30_000);
        afterAll(() => front.close());
        canvasExtensionHostSuite('the extension host', () => createFrontExtensionChild(front.channel));
    });

    it.each(['node', 'server'])('opens a saved canvas and ends it with the server (%s runs it)', async owner => {
        const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'coc-canvas-repo-')));
        const front = await startRustFront('127.0.0.1', { COC_STORE_OWNER_CANVAS_EXTENSIONS: owner }, false, undefined, ['canvasExtensions:', '  enabled: true']);
        try {
            const folder = path.join(root, '.github', 'extensions', 'counter');
            fs.mkdirSync(folder, { recursive: true });
            fs.copyFileSync(COUNTER, path.join(folder, 'extension.mjs'));
            const { id: workspaceId } = await rpcAddRepo(front.url)(root, 'Canvas');
            const store = new SqliteProcessStore({ dbPath: path.join(front.dataDir, 'processes.db') });
            try {
                await store.addProcess({ id: 'canvas-chat', type: 'chat', status: 'completed', promptPreview: 'Canvas',
                    fullPrompt: 'Canvas', startTime: new Date(), metadata: { type: 'chat', workspaceId } });
            } finally {
                store.close();
            }
            const saved = new CanvasStore(front.dataDir).createCanvas({
                workspaceId, processId: 'canvas-chat', type: 'copilot-extension', title: 'Counter', editor: 'ai',
                content: JSON.stringify({ extensionKey: `${workspaceId}:counter`, canvasId: 'counter', instanceId: 'one', input: { count: 41 }, title: 'Counter' }),
            });
            const files = createCocClient(FileService, createCocTransport({ baseUrl: front.url }));
            const opened = await files.runCanvas({
                root: { kind: RootKind.ARTIFACTS }, path: recordDocumentId(workspaceId, saved.id), op: { case: 'openExtension', value: {} },
            });
            expect(opened).toMatchObject({ instanceId: 'one', extensionKey: `${workspaceId}:counter` });
            expect(await (await fetch(opened.url!)).json()).toEqual({ count: 41 });
            await front.close();
            await expect(fetch(opened.url!)).rejects.toThrow();
        } finally {
            await front.close();
            fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
        }
    }, 90_000);
});
