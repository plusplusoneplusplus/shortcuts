import * as fs from 'fs';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';
import type { AddressInfo } from 'net';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Code } from '@connectrpc/connect';
import { DocumentKind, FileService, RootKind, createCocClient, createCocTransport } from '@plusplusoneplusplus/coc-api';
import type { ProcessStore } from '@plusplusoneplusplus/forge';
import { createRpcHandler } from '../../src/server/rpc/rpc-handler';
import { createArtifactFiles, decodeDocumentId, encodeDocumentId, type ArtifactFilesDeps } from '../../src/server/rpc/artifact-files';
import { createFileService, type FileServiceDeps } from '../../src/server/rpc/file-service';
import { registerCanvasRoutes } from '../../src/server/canvas/canvas-routes';
import type { CanvasMutationService } from '../../src/server/canvas/canvas-mutation-service';
import type { CanvasRecord } from '../../src/server/canvas/canvas-store';
import { PeerChannel } from '../../src/server/peers/peer-channel';
import { registerPeerRpc } from '../../src/server/peers/peer-rpc';
import { registerPeerService } from '../../src/server/rpc/peer-service';

/** A FileService that serves only artifacts roots (and the event channel, given one). */
const artifactsHandler = (deps: ArtifactFilesDeps, channel?: PeerChannel) => createRpcHandler(router => {
    if (channel) {registerPeerService(router, channel);}
    router.service(FileService, createFileService({
        artifacts: createArtifactFiles(deps), notes: {} as FileServiceDeps['notes'], repos: {} as FileServiceDeps['repos'],
        projectFiles: {} as FileServiceDeps['projectFiles'],
    }));
});

const PROJECT = 'group-app';

describe('Connect RPC: FileService artifacts roots', () => {
    let rpcServer: http.Server;
    let baseUrl: string;
    let dataDir: string;
    let canvases: CanvasMutationService;
    let kusto: boolean;
    let a1: CanvasRecord;
    let img: CanvasRecord;
    /** What the remoteChats dep answers for `remote-chat`. */
    let remoteHost: { peer: string; label: string; chatId: string } | undefined;
    /** This server's event channel, once a test opens one. */
    let channel: PeerChannel | undefined;

    const at = (record: CanvasRecord, iso: string) => {
        // Pin updatedAt so the newest-first order is deterministic.
        const file = path.join(dataDir, 'repos', PROJECT, record.type === 'kusto' ? 'canvases' : 'artifacts', record.id, 'canvas.json');
        fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, 'utf8')), updatedAt: iso }));
    };
    const idOf = (record: CanvasRecord) => encodeDocumentId({ kind: 'artifact', workspaceId: PROJECT, artifactId: record.id });

    beforeEach(async () => {
        kusto = false;
        remoteHost = undefined;
        channel = undefined;
        dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-rpc-docs-'));
        canvases = registerCanvasRoutes([], dataDir, undefined, undefined, () => kusto);
        a1 = canvases.records.createCanvas({ workspaceId: PROJECT, title: 'a1', type: 'markdown', content: '# Hello', processId: 'chat-1', editor: 'ai' });
        img = canvases.records.createCanvas({ workspaceId: PROJECT, title: 'img', type: 'image', mimeType: 'image/png', content: 'iVBORw0KGgo=', editor: 'ai' });
        at(a1, '2026-12-13T03:00:00Z');
        at(img, '2026-12-13T01:00:00Z');
        const store = { getProcess: async (id: string) => (id === 'chat-1' ? { id, metadata: { workspaceId: PROJECT } } : undefined) } as unknown as ProcessStore;
        const handleRpc = artifactsHandler({
            store, canvases,
            remoteChats: { remoteChatHost: chatId => (chatId === 'remote-chat' ? remoteHost : undefined) },
            peers: { request: (...args) => channel!.request(...args) },
        });
        rpcServer = http.createServer((req, res) => { if (!handleRpc(req, res)) { res.writeHead(404); res.end(); } });
        await new Promise<void>(resolve => rpcServer.listen(0, '127.0.0.1', resolve));
        baseUrl = `http://127.0.0.1:${(rpcServer.address() as AddressInfo).port}`;
    });

    afterEach(async () => {
        rpcServer.closeAllConnections();
        await new Promise<void>(resolve => rpcServer.close(() => resolve()));
        canvases.dispose();
        fs.rmSync(dataDir, { recursive: true, force: true });
    });

    const files = () => createCocClient(FileService, createCocTransport({ baseUrl }));
    /** An artifacts root: a project or repo id, and a chat to keep one chat's records. */
    const root = (id = '', chat = '') => ({ kind: RootKind.ARTIFACTS, id, name: chat });
    const row = (f: { name: string; document?: { kind: DocumentKind; format: string; editable: boolean; projectId: string } }) =>
        [f.document?.kind, f.name, f.document?.format, f.document?.editable, f.document?.projectId];

    it('lists a project\'s artifacts newest first, and a chat\'s artifacts only', async () => {
        const { files: listed } = await files().listFiles({ root: root(PROJECT) });
        expect(listed.map(row)).toEqual([
            [DocumentKind.ARTIFACT, 'a1', 'markdown', true, PROJECT],
            [DocumentKind.ARTIFACT, 'img', 'image', false, PROJECT],
        ]);
        const chat = await files().listFiles({ root: root('', 'chat-1') });
        expect(chat.files.map(f => [f.document?.chatId, f.name])).toEqual([['chat-1', 'a1']]);
        await expect(files().listFiles({ root: root('', 'nope') })).rejects.toMatchObject({ code: Code.NotFound });
    });

    it('reads and updates an artifact with its revision, and refuses a stale one', async () => {
        const id = idOf(a1);
        const { file, content } = await files().getFile({ root: root(), path: id });
        expect(content).toBe('# Hello');
        expect(file).toMatchObject({ revision: '1', document: { lastEditor: 'ai', chatId: 'chat-1' } });
        const updated = await files().updateFile({ root: root(), path: id, content: '# Bye', baseRevision: '1', updateMask: { paths: ['content'] } });
        expect(updated.file).toMatchObject({ revision: '2', document: { lastEditor: 'user' } });
        expect(canvases.records.getCanvas(PROJECT, a1.id)?.content).toBe('# Bye');
        await expect(files().updateFile({ root: root(), path: id, content: 'x', baseRevision: '1', updateMask: { paths: ['content'] } })).rejects.toMatchObject({ code: Code.Aborted });
        await expect(files().updateFile({ root: root(), path: idOf(img), content: 'x', updateMask: { paths: ['content'] } })).rejects.toMatchObject({ code: Code.FailedPrecondition });
        await expect(files().updateFile({ root: root(), path: id, updateMask: { paths: ['format'] } })).rejects.toMatchObject({ code: Code.InvalidArgument });
        await expect(files().updateFile({ root: root(), path: id, content: 'x' })).rejects.toMatchObject({ code: Code.InvalidArgument });
        await expect(files().deleteFile({ root: root(), path: id })).rejects.toMatchObject({ code: Code.InvalidArgument });
    });

    it('renames by name mask, keeps saved versions, and reads one', async () => {
        const id = idOf(a1);
        await files().updateFile({ root: root(), path: id, content: '# Two', baseRevision: '1', updateMask: { paths: ['content'] } });
        const renamed = await files().updateFile({ root: root(), path: id, file: { name: 'Plan' }, updateMask: { paths: ['name'] } });
        expect(renamed.file).toMatchObject({ name: 'Plan', revision: '3' });
        expect((await files().getFile({ root: root(), path: id })).content).toBe('# Two');
        const versions = await files().listFiles({ root: root(), path: id, versions: true });
        expect(versions.files.map(f => [f.revision, f.name])).toEqual([['3', 'Plan'], ['2', 'a1'], ['1', 'a1']]);
        const first = await files().getFile({ root: root(), path: id, revision: '1' });
        expect([first.file?.revision, first.content]).toEqual(['1', '# Hello']);
        await expect(files().getFile({ root: root(), path: id, revision: '9' })).rejects.toMatchObject({ code: Code.NotFound });
        // An image can still be renamed.
        await expect(files().updateFile({ root: root(), path: idOf(img), file: { name: 'Shot' }, updateMask: { paths: ['name'] } })).resolves.toBeTruthy();
    });

    it('lists canvases only when asked, and gates Kusto creates and runs on the feature', async () => {
        await expect(files().createFile({ root: root(PROJECT), format: 'kusto', content: '{}' }))
            .rejects.toMatchObject({ code: Code.FailedPrecondition });
        kusto = true;
        const created = await files().createFile({ root: root(PROJECT), format: 'kusto', name: 'Q', content: '{}' });
        expect(created.file).toMatchObject({ name: 'Q', document: { kind: DocumentKind.CANVAS, format: 'kusto', editable: false } });
        expect((await files().listFiles({ root: root(PROJECT) })).files.some(f => f.document?.kind === DocumentKind.CANVAS)).toBe(false);
        expect((await files().listFiles({ root: root(PROJECT), canvases: true })).files.map(f => f.name)).toEqual(['Q']);
        const run = (p: string) => files().runCanvas({ root: root(), path: p, op: { case: 'kusto', value: {} } });
        await expect(run(idOf(a1))).rejects.toMatchObject({ code: Code.InvalidArgument });
        kusto = false;
        await expect(run(created.file!.path)).rejects.toMatchObject({ code: Code.FailedPrecondition });
        await expect(files().createFile({ root: root(PROJECT), format: 'html' })).rejects.toMatchObject({ code: Code.InvalidArgument });
        await expect(files().runCanvas({ root: { kind: RootKind.REPO, id: PROJECT }, path: created.file!.path, op: { case: 'kusto', value: {} } }))
            .rejects.toMatchObject({ code: Code.InvalidArgument });
    });

    it('creates a Markdown artifact for a chat', async () => {
        const created = await files().createFile({ root: root('', 'chat-1'), name: 'Plan', content: '# Plan' });
        expect(created.file).toMatchObject({ name: 'Plan', document: { chatId: 'chat-1', format: 'markdown', projectId: PROJECT } });
        const ref = decodeDocumentId(created.file!.path);
        expect(canvases.records.getCanvas(PROJECT, ref.artifactId)?.content).toBe('# Plan');
    });

    it('treats a malformed id as not found', async () => {
        expect(() => decodeDocumentId('garbage')).toThrow(/not found/);
        await expect(files().getFile({ root: root(), path: 'garbage' })).rejects.toMatchObject({ code: Code.NotFound });
    });

    describe('bare record ids (artifact:// links)', () => {
        it('reads an artifact and its versions by record id alone, returning its full id', async () => {
            const { file, content } = await files().getFile({ root: root(), path: a1.id });
            expect(file?.path).toBe(idOf(a1));
            expect(content).toBe('# Hello');
            await files().updateFile({ root: root(), path: idOf(a1), content: '# Two', updateMask: { paths: ['content'] } });
            expect((await files().getFile({ root: root(), path: a1.id, revision: '1' })).content).toBe('# Hello');
            expect((await files().listFiles({ root: root(), path: a1.id, versions: true })).files.map(f => f.revision)).toEqual(['2', '1']);
        });

        it('resolves the workspace from chat_id, and prefers the chat\'s own record across workspaces', async () => {
            const mine = canvases.records.createCanvas({ id: 'dup-plan', workspaceId: PROJECT, title: 'mine', type: 'html', content: '<p>mine</p>', processId: 'chat-1', editor: 'ai' });
            const other = canvases.records.createCanvas({ id: 'dup-plan', workspaceId: 'repo-other', title: 'other', type: 'html', content: '<p>other</p>', processId: 'chat-2', editor: 'ai' });
            expect(canvases.records.findWorkspaceIds('dup-plan').sort()).toEqual([PROJECT, 'repo-other'].sort());
            // chat-1 is on this server: its workspace.
            expect((await files().getFile({ root: root('', 'chat-1'), path: mine.id })).content).toBe('<p>mine</p>');
            // chat-2 is not a known process: the record it wrote, found across workspaces.
            const found = await files().getFile({ root: root('', 'chat-2'), path: other.id });
            expect([found.file?.document?.repoId, found.content]).toEqual(['repo-other', '<p>other</p>']);
            // A canvas record id works too.
            kusto = true;
            const q = await files().createFile({ root: root(PROJECT), format: 'kusto', name: 'Q', content: '{}' });
            const ref = decodeDocumentId(q.file!.path);
            expect((await files().getFile({ root: root(), path: ref.artifactId })).file?.document?.kind).toBe(DocumentKind.CANVAS);
        });

        it('is NOT_FOUND when no workspace has the record', async () => {
            await expect(files().getFile({ root: root(), path: 'art-missing' })).rejects.toMatchObject({ code: Code.NotFound });
            await expect(files().getFile({ root: root('', 'chat-1'), path: 'art-missing' })).rejects.toMatchObject({ code: Code.NotFound });
            await expect(files().listFiles({ root: root(), path: 'art-missing', versions: true })).rejects.toMatchObject({ code: Code.NotFound });
            await expect(files().getFile({ root: root(), path: '../escape' })).rejects.toMatchObject({ code: Code.NotFound });
        });

        it('reads a remote sandbox thread\'s record from that server\'s FileService over the event channel', async () => {
            const remoteDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-rpc-docs-remote-'));
            const remoteCanvases = registerCanvasRoutes([], remoteDir, undefined, undefined, () => false);
            remoteCanvases.records.createCanvas({ id: 'art-remote', workspaceId: 'sandbox-abc', title: 'Remote', type: 'html', content: '<p>remote</p>', processId: 'host-chat', editor: 'ai' });
            const remoteStore = { getProcess: async (id: string) => (id === 'host-chat' ? { id, metadata: { workspaceId: 'sandbox-abc' } } : undefined) } as unknown as ProcessStore;
            const remoteChannel = new PeerChannel('remote-id', remoteDir);
            channel = new PeerChannel('home-id', dataDir);
            const handle = artifactsHandler({ store: remoteStore, canvases: remoteCanvases }, remoteChannel);
            registerPeerRpc(remoteChannel, () => handle.router());
            const remote = http.createServer((req, res) => { if (!handle(req, res)) { res.writeHead(404); res.end(); } });
            await new Promise<void>(resolve => remote.listen(0, '127.0.0.1', resolve));
            try {
                channel.setPeers([{ identity: 'remote-id', url: `http://127.0.0.1:${(remote.address() as AddressInfo).port}` }]);
                remoteHost = { peer: 'remote-id', label: 'Devbox', chatId: 'host-chat' };
                const { file, content } = await files().getFile({ root: root('', 'remote-chat'), path: 'art-remote' });
                expect([file?.name, content, file?.document?.chatId]).toEqual(['Remote', '<p>remote</p>', 'host-chat']);
                expect((await files().listFiles({ root: root('', 'remote-chat'), path: 'art-remote', versions: true })).files.map(f => f.revision)).toEqual(['1']);
                await expect(files().getFile({ root: root('', 'remote-chat'), path: 'art-gone' })).rejects.toMatchObject({ code: Code.NotFound });
            } finally {
                await channel.close();
                await remoteChannel.close();
                remote.closeAllConnections();
                await new Promise<void>(resolve => remote.close(() => resolve()));
                remoteCanvases.dispose();
                fs.rmSync(remoteDir, { recursive: true, force: true });
            }
        });

        it('tells the user to update a remote server that predates calls over the event channel', async () => {
            channel = { request: async () => undefined } as unknown as PeerChannel;
            remoteHost = { peer: 'remote-id', label: 'Devbox', chatId: 'host-chat' };
            await expect(files().getFile({ root: root('', 'remote-chat'), path: 'art-remote' }))
                .rejects.toMatchObject({ code: Code.Unimplemented, rawMessage: expect.stringContaining('Update CoC on Devbox') });
        });
    });
});
