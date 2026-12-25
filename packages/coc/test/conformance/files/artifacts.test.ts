/** Artifact and canvas records over FileService's artifacts roots. */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { fromJson } from '@bufbuild/protobuf';
import { ValueSchema } from '@bufbuild/protobuf/wkt';
import { Code, ConnectError } from '@connectrpc/connect';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
    DocumentKind, FileService, RootKind, SettingScopeKind, SettingService, createCocClient, createCocTransport, parseDocumentId, recordDocumentId as recordPath,
} from '@plusplusoneplusplus/coc-api';
import { CanvasStore } from '../../../src/server/canvas/canvas-store';
import { rustFrontUnavailable } from '../targets';
import { startFilesServer } from '../without-node';

const WS = 'ws';

/** The artifacts root of a workspace (or of one chat in it); without either, records are addressed by document path. */
const artifactsRoot = (workspaceId = '', chatId = '') => ({ kind: RootKind.ARTIFACTS, id: workspaceId, name: chatId });

async function rpcFailure(call: Promise<unknown>): Promise<ConnectError> {
    try {
        await call;
    } catch (error) {
        return ConnectError.from(error);
    }
    throw new Error('expected the call to fail');
}
const rpcCode = async (call: Promise<unknown>) => (await rpcFailure(call)).code;

const connect = (url: string) => createCocClient(FileService, createCocTransport({ baseUrl: url }));

describe.skipIf(rustFrontUnavailable())('artifact records', () => {
    let dataDir: string;
    let store: CanvasStore;
    let server: Awaited<ReturnType<typeof startFilesServer>>;
    let rpc: ReturnType<typeof connect>;

    beforeEach(async () => {
        dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-artifact-records-'));
        store = new CanvasStore(dataDir);
        server = await startFilesServer(dataDir);
        rpc = connect(server.url);
    });
    afterEach(() => server.close());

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

    it('tells Canvas records from artifacts, and fails NotFound for unknown ids', async () => {
        const query = store.createCanvas({ workspaceId: WS, title: 'Query', type: 'kusto', content: '{}' });
        const read = await rpc.getFile({ root: artifactsRoot(), path: recordPath(WS, query.id) });
        expect(read.file?.document).toMatchObject({ kind: DocumentKind.CANVAS, format: 'kusto' });
        expect(read.content).toBe('{}');
        expect(await rpcCode(rpc.getFile({ root: artifactsRoot(), path: recordPath(WS, 'missing-1234') }))).toBe(Code.NotFound);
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

    it('creates a Kusto canvas in a chat', async () => {
        const settings = createCocClient(SettingService, createCocTransport({ baseUrl: server.url }));
        await settings.updateSettings({ scope: { kind: SettingScopeKind.SERVER }, values: { 'kusto.enabled': fromJson(ValueSchema, true) } });
        const created = await rpc.createFile({ root: artifactsRoot(WS, 'chat'), format: 'kusto', name: 'Q', content: '{"query":"T | take 1"}' });
        expect(created.file?.document).toMatchObject({ format: 'kusto', chatId: 'chat' });
        const { artifactId } = parseDocumentId(created.file!.path)!;
        expect(store.getCanvas(WS, artifactId)).toMatchObject({ type: 'kusto', title: 'Q', processId: 'chat' });
    });
});
