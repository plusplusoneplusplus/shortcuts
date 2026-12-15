import * as fs from 'fs';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';
import type { AddressInfo } from 'net';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Code } from '@connectrpc/connect';
import { DocumentKind, DocumentService, createCocClient, createCocTransport } from '@plusplusoneplusplus/coc-api';
import type { ProcessStore } from '@plusplusoneplusplus/forge';
import { createRpcHandler } from '../../src/server/rpc/rpc-handler';
import { decodeDocumentId, encodeDocumentId, registerDocumentService } from '../../src/server/rpc/document-service';
import { registerCanvasRoutes } from '../../src/server/canvas/canvas-routes';
import type { CanvasMutationService } from '../../src/server/canvas/canvas-mutation-service';
import type { CanvasRecord } from '../../src/server/canvas/canvas-store';
import { NotesConflictError, type NotesFileOps } from '../../src/server/notes/notes-file-ops';

const PROJECT = 'group-app';

describe('Connect RPC: DocumentService', () => {
    let rest: { method: string; url: string; body: unknown }[];
    let rpcServer: http.Server;
    let baseUrl: string;
    let dataDir: string;
    let canvases: CanvasMutationService;
    let kusto: boolean;
    let a1: CanvasRecord;
    let img: CanvasRecord;
    /** What the remoteChats dep answers for `remote-chat`. */
    let remoteHost: { baseUrl: string; chatId: string } | undefined;

    const at = (record: CanvasRecord, iso: string) => {
        // Pin updatedAt so the newest-first order is deterministic.
        const file = path.join(dataDir, 'repos', PROJECT, record.type === 'kusto' ? 'canvases' : 'artifacts', record.id, 'canvas.json');
        fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, 'utf8')), updatedAt: iso }));
    };
    const idOf = (record: CanvasRecord) => encodeDocumentId({ kind: 'artifact', workspaceId: PROJECT, artifactId: record.id });

    beforeEach(async () => {
        rest = [];
        kusto = false;
        remoteHost = undefined;
        dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-rpc-docs-'));
        canvases = registerCanvasRoutes([], dataDir, undefined, undefined, () => kusto);
        a1 = canvases.records.createCanvas({ workspaceId: PROJECT, title: 'a1', type: 'markdown', content: '# Hello', processId: 'chat-1', editor: 'ai' });
        img = canvases.records.createCanvas({ workspaceId: PROJECT, title: 'img', type: 'image', mimeType: 'image/png', content: 'iVBORw0KGgo=', editor: 'ai' });
        at(a1, '2026-12-13T03:00:00Z');
        at(img, '2026-12-13T01:00:00Z');
        const store = { getProcess: async (id: string) => (id === 'chat-1' ? { id, metadata: { workspaceId: PROJECT } } : undefined) } as unknown as ProcessStore;
        const log = (method: string, url: string, body?: unknown) => { rest.push({ method, url, body }); };
        const notes: NotesFileOps = {
            tree: async () => ({
                tree: [{ name: 'Plans', path: 'Plans', type: 'notebook', children: [{ name: 'Launch.md', path: 'Plans/Launch.md', type: 'page', lastModifiedAt: '2026-12-13T02:00:00Z' }] }],
                notesRoot: '/notes', rootId: 'default', systemFolders: [],
            }),
            read: async (_ws, path) => { log('notes.read', path); return { content: '# Launch', mtime: 1765594800000 }; },
            write: async (_ws, path, content, expectedMtime) => {
                log('notes.write', path, { path, content, expectedMtime });
                if (expectedMtime === 1) {throw new NotesConflictError(1765594800000, '# Launch');}
                return { mtime: 1765594900000 };
            },
            create: async (_ws, path, type) => { log('notes.create', path); return { path, type }; },
            rename: async () => { throw new Error('unexpected rename'); },
            remove: async (_ws, path) => { log('notes.remove', path); },
            order: async () => {},
            search: async () => ({ results: [{ path: 'Plans/Launch.md', matches: [{ line: 0, text: 'Launch.md' }, { line: 3, text: 'We launch on Friday' }] }], truncated: false }),
        };
        const handleRpc = createRpcHandler(router => registerDocumentService(router, {
            store, canvases, notes,
            remoteChats: { remoteChatHost: chatId => (chatId === 'remote-chat' ? remoteHost : undefined) },
        }));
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

    const docs = () => createCocClient(DocumentService, createCocTransport({ baseUrl }));

    it('lists a project\'s artifacts and notes newest first, and a chat\'s artifacts only', async () => {
        const { documents } = await docs().listDocuments({ projectId: PROJECT });
        expect(documents.map(d => [d.kind, d.title, d.format, d.editable, d.projectId])).toEqual([
            [DocumentKind.ARTIFACT, 'a1', 'markdown', true, PROJECT],
            [DocumentKind.NOTE, 'Launch', 'markdown', true, PROJECT],
            [DocumentKind.ARTIFACT, 'img', 'image', false, PROJECT],
        ]);
        const chat = await docs().listDocuments({ chatId: 'chat-1' });
        expect(chat.documents.map(d => [d.chatId, d.title])).toEqual([['chat-1', 'a1']]);
        await expect(docs().listDocuments({ chatId: 'nope' })).rejects.toMatchObject({ code: Code.NotFound });
    });

    it('reads and updates an artifact with its revision, and refuses a stale one', async () => {
        const id = idOf(a1);
        const { document, content } = await docs().getDocument({ id });
        expect(content).toBe('# Hello');
        expect(document).toMatchObject({ revision: '1', lastEditor: 'ai', chatId: 'chat-1' });
        const updated = await docs().updateDocument({ id, content: '# Bye', baseRevision: '1' });
        expect(updated.document).toMatchObject({ revision: '2', lastEditor: 'user' });
        expect(canvases.records.getCanvas(PROJECT, a1.id)?.content).toBe('# Bye');
        await expect(docs().updateDocument({ id, content: 'x', baseRevision: '1' })).rejects.toMatchObject({ code: Code.Aborted });
        await expect(docs().updateDocument({ id: idOf(img), content: 'x' })).rejects.toMatchObject({ code: Code.FailedPrecondition });
        await expect(docs().updateDocument({ id, updateMask: { paths: ['format'] } })).rejects.toMatchObject({ code: Code.InvalidArgument });
    });

    it('renames by title mask, keeps saved versions, and reads one', async () => {
        const id = idOf(a1);
        await docs().updateDocument({ id, content: '# Two', baseRevision: '1' });
        const renamed = await docs().updateDocument({ id, title: 'Plan', updateMask: { paths: ['title'] } });
        expect(renamed.document).toMatchObject({ title: 'Plan', revision: '3' });
        expect((await docs().getDocument({ id })).content).toBe('# Two');
        const versions = await docs().listDocuments({ versionsOf: id });
        expect(versions.documents.map(d => [d.revision, d.title])).toEqual([['3', 'Plan'], ['2', 'a1'], ['1', 'a1']]);
        const first = await docs().getDocument({ id, revision: '1' });
        expect([first.document?.revision, first.content]).toEqual(['1', '# Hello']);
        await expect(docs().getDocument({ id, revision: '9' })).rejects.toMatchObject({ code: Code.NotFound });
        // An image can still be renamed.
        await expect(docs().updateDocument({ id: idOf(img), title: 'Shot', updateMask: { paths: ['title'] } })).resolves.toBeTruthy();
    });

    it('lists canvases only when asked, and gates Kusto creates and runs on the feature', async () => {
        await expect(docs().createDocument({ projectId: PROJECT, kind: DocumentKind.CANVAS, format: 'kusto', content: '{}' }))
            .rejects.toMatchObject({ code: Code.FailedPrecondition });
        kusto = true;
        const created = await docs().createDocument({ projectId: PROJECT, kind: DocumentKind.CANVAS, format: 'kusto', title: 'Q', content: '{}' });
        expect(created.document).toMatchObject({ kind: DocumentKind.CANVAS, format: 'kusto', title: 'Q', editable: false });
        expect((await docs().listDocuments({ projectId: PROJECT })).documents.some(d => d.kind === DocumentKind.CANVAS)).toBe(false);
        expect((await docs().listDocuments({ projectId: PROJECT, kind: DocumentKind.CANVAS })).documents.map(d => d.title)).toEqual(['Q']);
        await expect(docs().runDocument({ id: idOf(a1) })).rejects.toMatchObject({ code: Code.InvalidArgument });
        kusto = false;
        await expect(docs().runDocument({ id: created.document!.id })).rejects.toMatchObject({ code: Code.FailedPrecondition });
        await expect(docs().createDocument({ projectId: PROJECT, kind: DocumentKind.CANVAS, format: 'html' }))
            .rejects.toMatchObject({ code: Code.InvalidArgument });
    });

    it('reads and updates a note with its mtime as the revision', async () => {
        const id = encodeDocumentId({ kind: 'note', workspaceId: PROJECT, path: 'Plans/Launch.md' });
        const { document } = await docs().getDocument({ id });
        expect(document).toMatchObject({ kind: DocumentKind.NOTE, title: 'Launch', path: 'Plans/Launch.md', revision: '1765594800000' });
        const updated = await docs().updateDocument({ id, content: '# Launch!', baseRevision: document!.revision });
        expect(updated.document?.revision).toBe('1765594900000');
        expect(rest.at(-1)?.body).toEqual({ path: 'Plans/Launch.md', content: '# Launch!', expectedMtime: 1765594800000 });
        await expect(docs().updateDocument({ id, content: 'x', baseRevision: '1' })).rejects.toMatchObject({ code: Code.Aborted });
    });

    it('creates a Markdown artifact for a chat and a note page with content', async () => {
        const artifactDoc = await docs().createDocument({ chatId: 'chat-1', kind: DocumentKind.ARTIFACT, title: 'Plan', content: '# Plan' });
        expect(artifactDoc.document).toMatchObject({ title: 'Plan', chatId: 'chat-1', format: 'markdown', projectId: PROJECT });
        const ref = decodeDocumentId(artifactDoc.document!.id);
        expect(ref.kind === 'artifact' && canvases.records.getCanvas(PROJECT, ref.artifactId)?.content).toBe('# Plan');
        rest.length = 0;
        const note = await docs().createDocument({ projectId: PROJECT, kind: DocumentKind.NOTE, path: 'Ideas/Todo.md', content: '# Todo' });
        expect(rest.map(r => [r.method, r.url])).toEqual([
            ['notes.create', 'Ideas/Todo.md'],
            ['notes.write', 'Ideas/Todo.md'],
            ['notes.read', 'Ideas/Todo.md'],
        ]);
        expect(note.document?.path).toBe('Ideas/Todo.md');
        await expect(docs().createDocument({ projectId: PROJECT, kind: DocumentKind.NOTE, path: 'x.txt' })).rejects.toMatchObject({ code: Code.InvalidArgument });
    });

    it('treats a malformed id as not found', async () => {
        expect(() => decodeDocumentId('garbage')).toThrow(/not found/);
        await expect(docs().getDocument({ id: 'garbage' })).rejects.toMatchObject({ code: Code.NotFound });
    });

    describe('bare record ids (artifact:// links)', () => {
        it('reads an artifact and its versions by record id alone, returning its full id', async () => {
            const { document, content } = await docs().getDocument({ id: a1.id });
            expect(document?.id).toBe(idOf(a1));
            expect(content).toBe('# Hello');
            await docs().updateDocument({ id: idOf(a1), content: '# Two' });
            expect((await docs().getDocument({ id: a1.id, revision: '1' })).content).toBe('# Hello');
            expect((await docs().listDocuments({ versionsOf: a1.id })).documents.map(d => d.revision)).toEqual(['2', '1']);
        });

        it('resolves the workspace from chat_id, and prefers the chat\'s own record across workspaces', async () => {
            const mine = canvases.records.createCanvas({ id: 'dup-plan', workspaceId: PROJECT, title: 'mine', type: 'html', content: '<p>mine</p>', processId: 'chat-1', editor: 'ai' });
            const other = canvases.records.createCanvas({ id: 'dup-plan', workspaceId: 'repo-other', title: 'other', type: 'html', content: '<p>other</p>', processId: 'chat-2', editor: 'ai' });
            expect(canvases.records.findWorkspaceIds('dup-plan').sort()).toEqual([PROJECT, 'repo-other'].sort());
            // chat-1 is on this server: its workspace.
            expect((await docs().getDocument({ id: mine.id, chatId: 'chat-1' })).content).toBe('<p>mine</p>');
            // chat-2 is not a known process: the record it wrote, found across workspaces.
            const found = await docs().getDocument({ id: other.id, chatId: 'chat-2' });
            expect([found.document?.repoId, found.content]).toEqual(['repo-other', '<p>other</p>']);
            // A canvas record id works too.
            kusto = true;
            const q = await docs().createDocument({ projectId: PROJECT, kind: DocumentKind.CANVAS, format: 'kusto', title: 'Q', content: '{}' });
            const ref = decodeDocumentId(q.document!.id);
            expect((await docs().getDocument({ id: ref.kind === 'artifact' ? ref.artifactId : '' })).document?.kind).toBe(DocumentKind.CANVAS);
        });

        it('is NOT_FOUND when no workspace has the record', async () => {
            await expect(docs().getDocument({ id: 'art-missing' })).rejects.toMatchObject({ code: Code.NotFound });
            await expect(docs().getDocument({ id: 'art-missing', chatId: 'chat-1' })).rejects.toMatchObject({ code: Code.NotFound });
            await expect(docs().listDocuments({ versionsOf: 'art-missing' })).rejects.toMatchObject({ code: Code.NotFound });
            await expect(docs().getDocument({ id: '../escape' })).rejects.toMatchObject({ code: Code.NotFound });
        });

        it('proxies a remote sandbox thread\'s record to that server\'s DocumentService', async () => {
            const remoteDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-rpc-docs-remote-'));
            const remoteCanvases = registerCanvasRoutes([], remoteDir, undefined, undefined, () => false);
            remoteCanvases.records.createCanvas({ id: 'art-remote', workspaceId: 'sandbox-abc', title: 'Remote', type: 'html', content: '<p>remote</p>', processId: 'host-chat', editor: 'ai' });
            const remoteStore = { getProcess: async (id: string) => (id === 'host-chat' ? { id, metadata: { workspaceId: 'sandbox-abc' } } : undefined) } as unknown as ProcessStore;
            const handle = createRpcHandler(router => registerDocumentService(router, { store: remoteStore, canvases: remoteCanvases, notes: {} as NotesFileOps }));
            const remote = http.createServer((req, res) => { if (!handle(req, res)) { res.writeHead(404); res.end(); } });
            await new Promise<void>(resolve => remote.listen(0, '127.0.0.1', resolve));
            try {
                remoteHost = { baseUrl: `http://127.0.0.1:${(remote.address() as AddressInfo).port}`, chatId: 'host-chat' };
                const { document, content } = await docs().getDocument({ id: 'art-remote', chatId: 'remote-chat' });
                expect([document?.title, content, document?.chatId]).toEqual(['Remote', '<p>remote</p>', 'host-chat']);
                expect((await docs().listDocuments({ versionsOf: 'art-remote', chatId: 'remote-chat' })).documents.map(d => d.revision)).toEqual(['1']);
                await expect(docs().getDocument({ id: 'art-gone', chatId: 'remote-chat' })).rejects.toMatchObject({ code: Code.NotFound });
            } finally {
                remote.closeAllConnections();
                await new Promise<void>(resolve => remote.close(() => resolve()));
                remoteCanvases.dispose();
                fs.rmSync(remoteDir, { recursive: true, force: true });
            }
        });
    });
});
