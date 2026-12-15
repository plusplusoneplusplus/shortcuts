import * as http from 'http';
import type { AddressInfo } from 'net';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Code } from '@connectrpc/connect';
import { FileService, RootKind, createCocClient, createCocTransport } from '@plusplusoneplusplus/coc-api';
import { createRpcHandler } from '../../src/server/rpc/rpc-handler';
import { registerFileService } from '../../src/server/rpc/file-service';
import type { RepoTreeService } from '../../src/server/repos/tree-service';
import type { ProjectFileOps } from '../../src/server/workspaces/project-file-ops';
import { NotesConflictError, NotesOpError, type NotesFileOps } from '../../src/server/notes/notes-file-ops';

/** Notes roots (repo and project file roots: rpc-file-service-roots.test.ts). Canned REST answers keyed by `METHOD path?query`; anything else is a 404. */
type Reply = { status?: number; json?: unknown; raw?: { type: string; body: Buffer } };
type Routes = Record<string, Reply>;

describe('Connect RPC: FileService', () => {
    let routes: Routes;
    let requests: { method: string; url: string; body: unknown }[];
    let restServer: http.Server;
    let rpcServer: http.Server;
    let baseUrl: string;
    let notesOps: NotesFileOps;
    let notesCalls: unknown[][];

    beforeEach(async () => {
        routes = {};
        requests = [];
        restServer = http.createServer((req, res) => {
            let body = '';
            req.on('data', c => { body += c; });
            req.on('end', () => {
                requests.push({ method: req.method ?? '', url: req.url ?? '', body: body ? JSON.parse(body) : undefined });
                const hit = routes[`${req.method} ${req.url}`];
                if (hit?.raw) {
                    res.writeHead(200, { 'content-type': hit.raw.type });
                    res.end(hit.raw.body);
                    return;
                }
                res.writeHead(hit?.status ?? (hit ? 200 : 404), { 'content-type': 'application/json' });
                res.end(JSON.stringify(hit ? hit.json ?? {} : { error: 'Not found' }));
            });
        });
        await new Promise<void>(resolve => restServer.listen(0, '127.0.0.1', resolve));
        const restUrl = `http://127.0.0.1:${(restServer.address() as AddressInfo).port}`;
        notesCalls = [];
        const unexpected = (name: string) => async () => { throw new Error(`unexpected notes.${name}`); };
        notesOps = {
            tree: unexpected('tree'), read: unexpected('read'), write: unexpected('write'), create: unexpected('create'),
            rename: unexpected('rename'), remove: unexpected('remove'), order: async () => {}, search: unexpected('search'),
            saveAttachment: unexpected('saveAttachment'),
        };
        // Record each notes call, then run the per-test fake.
        const notes = Object.fromEntries((Object.keys(notesOps) as (keyof NotesFileOps)[]).map(name => [name, (...args: unknown[]) => {
            notesCalls.push([name, ...args]);
            return (notesOps[name] as (...a: unknown[]) => Promise<unknown>)(...args);
        }])) as unknown as NotesFileOps;
        const handleRpc = createRpcHandler(router => registerFileService(router, {
            notes,
            repos: { tree: {} as RepoTreeService, isDeleteEnabled: () => true },
            projectFiles: {} as ProjectFileOps,
        }));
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

    const client = () => createCocClient(FileService, createCocTransport({ baseUrl }));
    const repo = { kind: RootKind.REPO, id: 'ws1' };
    const notes = { kind: RootKind.NOTES, id: 'ws1', name: 'docs' };
    const project = { kind: RootKind.PROJECT_FILES, id: 'group-app' };

    it('validates the root and the update mask', async () => {
        await expect(client().listFiles({ root: { kind: RootKind.REPO } })).rejects.toMatchObject({ code: Code.InvalidArgument });
        await expect(client().listFiles({ root: { id: 'ws1' } })).rejects.toMatchObject({ code: Code.InvalidArgument });
        await expect(client().updateFile({ root: repo, path: 'a.ts' })).rejects.toMatchObject({ code: Code.InvalidArgument });
        await expect(client().updateFile({ root: repo, path: 'a.ts', updateMask: { paths: ['title'] } })).rejects.toMatchObject({ code: Code.InvalidArgument });
        await expect(client().updateFile({ root: repo, path: 'a.ts', updateMask: { paths: ['pinned'] } })).rejects.toMatchObject({ code: Code.InvalidArgument });
        await expect(client().updateFile({ root: project, path: 'a', updateMask: { paths: ['order'] } })).rejects.toMatchObject({ code: Code.InvalidArgument });
        expect(requests).toEqual([]);
    });

    describe('notes root', () => {
        const tree = [
            { name: 'Plans', path: 'Plans', type: 'notebook' as const, children: [
                { name: 'Launch.md', path: 'Plans/Launch.md', type: 'page' as const, lastModifiedAt: '2026-12-14T09:00:00.000Z' },
            ] },
            { name: 'Todo.md', path: 'Todo.md', type: 'page' as const },
        ];

        it('lists the tree flat or one folder, and reads pages with their mtime as revision', async () => {
            notesOps.tree = async () => ({ tree, notesRoot: '/data/notes', rootId: 'docs', systemFolders: ['Plans'] });
            notesOps.read = async () => ({ content: '- a', mtime: 1765700000000 });
            const top = await client().listFiles({ root: notes });
            expect(top.files.map(f => [f.path, f.isDir, f.system])).toEqual([['Plans', true, true], ['Todo.md', false, false]]);
            expect(top.rootPath).toBe('/data/notes');
            expect((await client().listFiles({ root: notes, recursive: true })).files.map(f => f.path)).toEqual(['Plans', 'Plans/Launch.md', 'Todo.md']);
            expect((await client().listFiles({ root: notes, path: 'Plans' })).files.map(f => f.path)).toEqual(['Plans/Launch.md']);
            await expect(client().listFiles({ root: notes, path: 'Todo.md' })).rejects.toMatchObject({ code: Code.NotFound });
            expect(await client().getFile({ root: notes, path: 'Todo.md' })).toMatchObject({ content: '- a', mimeType: 'text/markdown', file: { revision: '1765700000000' } });
            expect(notesCalls).toEqual([['tree', 'ws1', 'docs'], ['tree', 'ws1', 'docs'], ['tree', 'ws1', 'docs'], ['tree', 'ws1', 'docs'], ['read', 'ws1', 'Todo.md', 'docs']]);
        });

        it('keeps absolute note paths and lets the root folder be ordered', async () => {
            notesOps.read = async () => ({ content: '# Plan', mtime: 1 });
            await client().getFile({ root: notes, path: '/data/repos/ws1/tasks/x.plan.md' });
            await client().updateFile({ root: notes, path: '', file: { order: ['b.md', 'a.md'] }, updateMask: { paths: ['order'] } });
            expect(notesCalls).toEqual([['read', 'ws1', '/data/repos/ws1/tasks/x.plan.md', 'docs'], ['order', 'ws1', '', ['b.md', 'a.md'], 'docs']]);
        });

        it('creates folders and pages, writes with a revision check, moves, orders and deletes', async () => {
            notesOps.create = async (_ws, path, type) => ({ path, type });
            notesOps.write = async () => ({ mtime: 42 });
            notesOps.rename = async (_ws, _from, to) => ({ newPath: to, bindingsMoved: 0 });
            notesOps.remove = async () => {};
            expect((await client().createFile({ root: notes, path: 'Trips/Kyoto.md', content: '# Kyoto' })).file).toMatchObject({ path: 'Trips/Kyoto.md', revision: '42' });
            await client().createFile({ root: notes, path: 'Trips', isDir: true });
            await client().updateFile({ root: notes, path: 'Trips/Kyoto.md', content: '# K', baseRevision: '42', updateMask: { paths: ['content'] } });
            const moved = await client().updateFile({ root: notes, path: 'Trips/Kyoto.md', file: { path: 'Travel/Kyoto.md' }, updateMask: { paths: ['path'] } });
            expect(moved.file?.path).toBe('Travel/Kyoto.md');
            await client().updateFile({ root: notes, path: 'Travel', file: { order: ['Kyoto.md'] }, updateMask: { paths: ['order'] } });
            await client().deleteFile({ root: notes, path: 'Travel' });
            expect(notesCalls).toEqual([
                ['create', 'ws1', 'Trips/Kyoto.md', 'page', 'docs'],
                ['write', 'ws1', 'Trips/Kyoto.md', '# Kyoto', undefined, 'docs'],
                ['create', 'ws1', 'Trips', 'notebook', 'docs'],
                ['write', 'ws1', 'Trips/Kyoto.md', '# K', 42, 'docs'],
                ['rename', 'ws1', 'Trips/Kyoto.md', 'Travel/Kyoto.md', 'docs'],
                ['order', 'ws1', 'Travel', ['Kyoto.md'], 'docs'],
                ['remove', 'ws1', 'Travel', 'docs'],
            ]);
        });

        it('stores binary content as an attachment under a fresh name', async () => {
            notesOps.saveAttachment = async () => ({ path: '.attachments/1234.png' });
            const created = await client().createFile({ root: notes, path: 'shot.png', content: 'iVBO', binary: true });
            expect(created.file).toMatchObject({ path: '.attachments/1234.png', name: '1234.png', isDir: false });
            expect(notesCalls).toEqual([['saveAttachment', 'ws1', 'shot.png', Buffer.from('iVBO', 'base64'), 'docs']]);
            await expect(client().createFile({ root: notes, path: 'x', isDir: true, binary: true })).rejects.toMatchObject({ code: Code.InvalidArgument });
            notesOps.saveAttachment = async () => { throw new NotesOpError('File type ".exe" is not allowed', 400); };
            await expect(client().createFile({ root: notes, path: 'a.exe', content: 'AA==', binary: true })).rejects.toMatchObject({ code: Code.InvalidArgument });
        });

        it('maps a stale write to Aborted, a taken path to AlreadyExists and statuses to codes', async () => {
            notesOps.write = async () => { throw new NotesConflictError(2, 'theirs'); };
            notesOps.create = async () => { throw new NotesOpError('exists', 409); };
            notesOps.read = async () => { throw new NotesOpError('outside the notes folder', 403); };
            notesOps.remove = async () => { throw new NotesOpError('Workspace not found', 404); };
            await expect(client().updateFile({ root: notes, path: 'a.md', content: 'x', baseRevision: '1', updateMask: { paths: ['content'] } }))
                .rejects.toMatchObject({ code: Code.Aborted });
            await expect(client().createFile({ root: notes, path: 'a.md' })).rejects.toMatchObject({ code: Code.AlreadyExists });
            await expect(client().getFile({ root: notes, path: '/etc/x.md' })).rejects.toMatchObject({ code: Code.PermissionDenied });
            await expect(client().deleteFile({ root: notes, path: 'a.md' })).rejects.toMatchObject({ code: Code.NotFound });
        });

        it('splits search into name and text matches', async () => {
            notesOps.search = async () => ({ results: [
                { path: 'Plans/Launch.md', matches: [{ line: 0, text: 'Launch.md' }, { line: 3, text: 'We launch Monday' }] },
            ], truncated: false });
            expect((await client().searchFiles({ root: notes, query: 'launch' })).results.map(r => [r.path, r.line])).toEqual([['Plans/Launch.md', 0]]);
            const text = await client().searchFiles({ root: notes, query: 'launch', content: true });
            expect(text.results.map(r => [r.line, r.text, r.highlights[0]?.start])).toEqual([[3, 'We launch Monday', 3]]);
        });
    });
});
