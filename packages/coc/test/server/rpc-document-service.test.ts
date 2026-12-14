import * as http from 'http';
import type { AddressInfo } from 'net';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Code } from '@connectrpc/connect';
import { DocumentKind, DocumentService, createCocClient, createCocTransport } from '@plusplusoneplusplus/coc-api';
import type { ProcessStore } from '@plusplusoneplusplus/forge';
import { createRpcHandler } from '../../src/server/rpc/rpc-handler';
import { decodeDocumentId, encodeDocumentId, registerDocumentService } from '../../src/server/rpc/document-service';
import { NotesConflictError, type NotesFileOps } from '../../src/server/notes/notes-file-ops';

const PROJECT = 'group-app';

describe('Connect RPC: DocumentService', () => {
    let rest: { method: string; url: string; body: unknown }[];
    let restServer: http.Server;
    let rpcServer: http.Server;
    let baseUrl: string;
    let artifactRevision: number;

    const artifact = (id: string, extra: object = {}) => ({
        id, workspaceId: PROJECT, title: id, kind: 'markdown', revision: artifactRevision, updatedAt: '2026-12-13T03:00:00Z', processId: 'chat-1', ...extra,
    });

    beforeEach(async () => {
        rest = [];
        artifactRevision = 3;
        restServer = http.createServer((req, res) => {
            let body = '';
            req.on('data', c => { body += c; });
            req.on('end', () => {
                const parsed = body ? JSON.parse(body) : undefined;
                rest.push({ method: req.method ?? '', url: req.url ?? '', body: parsed });
                const send = (status: number, json: unknown) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(json)); };
                const url = req.url ?? '';
                if (req.method === 'GET' && url.startsWith(`/api/workspaces/${PROJECT}/artifacts?`)) {return send(200, { artifacts: [artifact('a1')] });}
                if (req.method === 'GET' && url === `/api/workspaces/${PROJECT}/artifacts`) {
                    return send(200, { artifacts: [artifact('a1'), artifact('img', { kind: 'image', updatedAt: '2026-12-13T01:00:00Z' }), null] });
                }
                if (req.method === 'GET' && url.startsWith(`/api/workspaces/${PROJECT}/artifacts/`)) {
                    const id = url.split('/').pop()!;
                    return send(200, { artifact: { ...artifact(id, id === 'img' ? { kind: 'image' } : {}), content: '# Hello' } });
                }
                if (req.method === 'PUT' && url.startsWith(`/api/workspaces/${PROJECT}/artifacts/`)) {
                    if (parsed.expectedRevision !== undefined && parsed.expectedRevision !== artifactRevision) {return send(409, { error: 'revision-conflict', currentRevision: artifactRevision });}
                    artifactRevision++;
                    return send(200, { artifact: artifact('a1') });
                }
                if (req.method === 'POST' && url === `/api/workspaces/${PROJECT}/canvases`) {
                    return send(201, { canvas: { ...artifact('new'), type: 'markdown', title: parsed.title, processId: parsed.processId } });
                }
                send(404, { error: 'not found' });
            });
        });
        await new Promise<void>(resolve => restServer.listen(0, '127.0.0.1', resolve));
        const restUrl = `http://127.0.0.1:${(restServer.address() as AddressInfo).port}`;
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
        const handleRpc = createRpcHandler(router => registerDocumentService(router, { store, getLocalBaseUrl: () => restUrl, notes }));
        rpcServer = http.createServer((req, res) => { if (!handleRpc(req, res)) { res.writeHead(404); res.end(); } });
        await new Promise<void>(resolve => rpcServer.listen(0, '127.0.0.1', resolve));
        baseUrl = `http://127.0.0.1:${(rpcServer.address() as AddressInfo).port}`;
    });

    afterEach(async () => {
        for (const server of [rpcServer, restServer]) {
            server.closeAllConnections();
            await new Promise<void>(resolve => server.close(() => resolve()));
        }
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
        expect(chat.documents.map(d => d.chatId)).toEqual(['chat-1']);
        expect(rest.at(-1)?.url).toBe(`/api/workspaces/${PROJECT}/artifacts?processId=chat-1`);
        await expect(docs().listDocuments({ chatId: 'nope' })).rejects.toMatchObject({ code: Code.NotFound });
    });

    it('reads and updates an artifact with its revision, and refuses a stale one', async () => {
        const id = encodeDocumentId({ kind: 'artifact', workspaceId: PROJECT, artifactId: 'a1' });
        const { document, content } = await docs().getDocument({ id });
        expect(content).toBe('# Hello');
        expect(document?.revision).toBe('3');
        const updated = await docs().updateDocument({ id, content: '# Bye', baseRevision: '3' });
        expect(updated.document?.revision).toBe('4');
        expect(rest.at(-1)?.body).toEqual({ content: '# Bye', expectedRevision: 3 });
        await expect(docs().updateDocument({ id, content: 'x', baseRevision: '3' })).rejects.toMatchObject({ code: Code.Aborted });
        const image = encodeDocumentId({ kind: 'artifact', workspaceId: PROJECT, artifactId: 'img' });
        await expect(docs().updateDocument({ id: image, content: 'x' })).rejects.toMatchObject({ code: Code.FailedPrecondition });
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
        expect(artifactDoc.document).toMatchObject({ title: 'Plan', chatId: 'chat-1', format: 'markdown' });
        expect(rest.at(-1)?.body).toEqual({ type: 'markdown', title: 'Plan', content: '# Plan', processId: 'chat-1' });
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

    it('searches artifact titles and notes by name and text', async () => {
        const found = await docs().searchDocuments({ projectId: PROJECT, query: 'launch' });
        expect(found.results.map(r => [r.document?.kind, r.document?.path, r.line, r.snippet])).toEqual([
            [DocumentKind.NOTE, 'Plans/Launch.md', 0, 'Launch'],
            [DocumentKind.NOTE, 'Plans/Launch.md', 3, 'We launch on Friday'],
        ]);
        expect(found.results[1]?.highlights.map(h => [h.start, h.length])).toEqual([[3, 6]]);
        const titles = await docs().searchDocuments({ projectId: PROJECT, query: 'img' });
        expect(titles.results.map(r => r.document?.kind)).toEqual([DocumentKind.ARTIFACT]);
        await expect(docs().searchDocuments({ projectId: PROJECT, query: '' })).rejects.toMatchObject({ code: Code.InvalidArgument });
    });

    it('deletes a note and refuses to delete an artifact', async () => {
        await docs().deleteDocument({ id: encodeDocumentId({ kind: 'note', workspaceId: PROJECT, path: 'Plans/Launch.md' }) });
        expect(rest.at(-1)).toMatchObject({ method: 'notes.remove', url: 'Plans/Launch.md' });
        await expect(docs().deleteDocument({ id: encodeDocumentId({ kind: 'artifact', workspaceId: PROJECT, artifactId: 'a1' }) }))
            .rejects.toMatchObject({ code: Code.FailedPrecondition });
    });

    it('treats a malformed id as not found', async () => {
        expect(() => decodeDocumentId('garbage')).toThrow(/not found/);
        await expect(docs().getDocument({ id: 'garbage' })).rejects.toMatchObject({ code: Code.NotFound });
    });
});
