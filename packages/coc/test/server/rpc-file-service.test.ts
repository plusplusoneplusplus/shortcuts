import * as http from 'http';
import type { AddressInfo } from 'net';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Code } from '@connectrpc/connect';
import { FileService, RootKind, createCocClient, createCocTransport } from '@plusplusoneplusplus/coc-api';
import { createRpcHandler } from '../../src/server/rpc/rpc-handler';
import { registerFileService } from '../../src/server/rpc/file-service';
import { NotesConflictError, NotesOpError, type NotesFileOps } from '../../src/server/notes/notes-file-ops';

/** Canned REST answers keyed by `METHOD path?query`; anything else is a 404. */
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
        };
        // Record each notes call, then run the per-test fake.
        const notes = Object.fromEntries((Object.keys(notesOps) as (keyof NotesFileOps)[]).map(name => [name, (...args: unknown[]) => {
            notesCalls.push([name, ...args]);
            return (notesOps[name] as (...a: unknown[]) => Promise<unknown>)(...args);
        }])) as unknown as NotesFileOps;
        const handleRpc = createRpcHandler(router => registerFileService(router, { getLocalBaseUrl: () => restUrl, notes }));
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

    describe('repo root', () => {
        it('lists folders, reads files and maps unknown repos to NotFound', async () => {
            routes['GET /api/repos/ws1/tree?path=src'] = { json: { entries: [
                { name: 'lib', type: 'dir', path: 'src/lib' }, { name: 'a.ts', type: 'file', size: 12, path: 'src/a.ts' },
            ], truncated: true } };
            routes['GET /api/repos/ws1/blob?path=logo.png'] = { json: { content: 'iVBO', encoding: 'base64', mimeType: 'image/png' } };
            const listed = await client().listFiles({ root: repo, path: 'src/' });
            expect(listed.files.map(f => [f.path, f.isDir, f.size])).toEqual([['src/lib', true, 0n], ['src/a.ts', false, 12n]]);
            expect(listed.truncated).toBe(true);
            expect(await client().getFile({ root: repo, path: 'logo.png' })).toMatchObject({ content: 'iVBO', binary: true, mimeType: 'image/png', file: { name: 'logo.png', size: 3n } });
            await expect(client().listFiles({ root: { kind: RootKind.REPO, id: 'missing' } })).rejects.toMatchObject({ code: Code.NotFound });
            await expect(client().listFiles({ root: repo, recursive: true })).rejects.toMatchObject({ code: Code.InvalidArgument });
        });

        it('creates only missing files, writes text and deletes entries', async () => {
            routes['GET /api/repos/ws1/blob?path=README.md'] = { json: { content: '# hi', encoding: 'utf-8', mimeType: 'text/markdown' } };
            routes['PUT /api/repos/ws1/blob?path=new.md'] = { json: { success: true } };
            routes['PUT /api/repos/ws1/blob?path=README.md'] = { json: { success: true } };
            routes['DELETE /api/repos/ws1/entry?path=old'] = { json: { success: true } };
            await expect(client().createFile({ root: repo, path: 'README.md', content: 'x' })).rejects.toMatchObject({ code: Code.AlreadyExists });
            expect((await client().createFile({ root: repo, path: 'new.md', content: 'hello' })).file).toMatchObject({ path: 'new.md', size: 5n });
            await client().updateFile({ root: repo, path: 'README.md', content: '# hello', updateMask: { paths: ['content'] } });
            await client().deleteFile({ root: repo, path: 'old' });
            expect(requests.filter(r => r.method !== 'GET').map(r => [r.method, r.url, r.body])).toEqual([
                ['PUT', '/api/repos/ws1/blob?path=new.md', { content: 'hello' }],
                ['PUT', '/api/repos/ws1/blob?path=README.md', { content: '# hello' }],
                ['DELETE', '/api/repos/ws1/entry?path=old', undefined],
            ]);
            await expect(client().createFile({ root: repo, path: 'dir', isDir: true })).rejects.toMatchObject({ code: Code.InvalidArgument });
        });

        it('searches names and text, one result per line', async () => {
            routes['GET /api/repos/ws1/search?q=idx&limit=50'] = { json: { results: [{ path: 'src/index.ts', indices: [4, 5, 6] }] } };
            routes['GET /api/repos/ws1/search/content?q=foo&limit=200'] = { json: { matches: [
                { path: 'a.ts', line: 2, text: 'foo = foo', startColumn: 0, endColumn: 3 },
                { path: 'a.ts', line: 2, text: 'foo = foo', startColumn: 6, endColumn: 9 },
            ] } };
            const byName = await client().searchFiles({ root: repo, query: 'idx' });
            expect(byName.results[0]).toMatchObject({ path: 'src/index.ts', line: 0, text: 'index.ts' });
            expect(byName.results[0].highlights.length).toBeGreaterThan(0);
            const byText = await client().searchFiles({ root: repo, query: 'foo', content: true });
            expect(byText.results.map(r => [r.path, r.line, r.highlights.map(h => h.start)])).toEqual([['a.ts', 2, [0, 6]]]);
        });

        it('passes the folder to name search', async () => {
            routes['GET /api/repos/ws1/search?q=readme&path=packages%2Fcoc-api&limit=50'] = { json: { results: [{ path: 'packages/coc-api/README.md', indices: [17] }] } };
            const found = await client().searchFiles({ root: repo, query: 'readme', path: 'packages/coc-api' });
            expect(found.results.map(r => r.path)).toEqual(['packages/coc-api/README.md']);
        });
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

    describe('project files root', () => {
        const listing = (entries: unknown[], pinnedFiles: string[] = []) => ({ json: { entries, pinnedFiles } });
        const brief = { path: 'brief.md', name: 'brief.md', type: 'file', size: 9, modifiedAt: '2026-12-14T09:00:00.000Z' };
        const data = { path: 'data', name: 'data', type: 'folder', modifiedAt: '2026-12-14T09:00:00.000Z' };
        const csv = { path: 'data/m.csv', name: 'm.csv', type: 'file', size: 4, modifiedAt: '2026-12-14T10:00:00.000Z' };

        it('lists recursively with pins, and reads text and binary content', async () => {
            routes['GET /api/repo-groups/group-app/files'] = listing([data, brief], ['brief.md']);
            routes['GET /api/repo-groups/group-app/files?path=data'] = listing([csv]);
            routes['GET /api/repo-groups/group-app/files/content?path=brief.md'] = { raw: { type: 'text/markdown; charset=utf-8', body: Buffer.from('# Brief\n') } };
            routes['GET /api/repo-groups/group-app/files/content?path=data%2Fm.csv'] = { raw: { type: 'application/octet-stream', body: Buffer.from([1, 2]) } };
            const all = await client().listFiles({ root: project, recursive: true });
            expect(all.files.map(f => [f.path, f.isDir, f.pinned])).toEqual([['data', true, false], ['data/m.csv', false, false], ['brief.md', false, true]]);
            expect(await client().getFile({ root: project, path: 'brief.md' })).toMatchObject({ content: '# Brief\n', binary: false, mimeType: 'text/markdown', file: { revision: brief.modifiedAt } });
            expect(await client().getFile({ root: project, path: 'data/m.csv' })).toMatchObject({ content: 'AQI=', binary: true });
            await expect(client().getFile({ root: project, path: 'nope.md' })).rejects.toMatchObject({ code: Code.NotFound });
        });

        it('writes base64 content with a revision check, moves, pins, makes folders and deletes', async () => {
            routes['GET /api/repo-groups/group-app/files'] = listing([data, brief, { ...brief, path: 'b.md', name: 'b.md' }]);
            routes['PUT /api/repo-groups/group-app/files/content'] = { json: {} };
            routes['POST /api/repo-groups/group-app/files/move'] = { json: {} };
            routes['POST /api/repo-groups/group-app/files/pin'] = { json: {} };
            routes['DELETE /api/repo-groups/group-app/files?path=data'] = { json: {} };
            await expect(client().createFile({ root: project, path: 'brief.md', content: 'x' })).rejects.toMatchObject({ code: Code.AlreadyExists });
            await expect(client().updateFile({ root: project, path: 'brief.md', content: 'x', baseRevision: 'old', updateMask: { paths: ['content'] } }))
                .rejects.toMatchObject({ code: Code.Aborted });
            await client().updateFile({ root: project, path: 'brief.md', content: 'hi', baseRevision: brief.modifiedAt, updateMask: { paths: ['content'] } });
            await client().updateFile({ root: project, path: 'brief.md', file: { path: 'b.md' }, updateMask: { paths: ['path'] } });
            await client().updateFile({ root: project, path: 'b.md', file: { pinned: true }, updateMask: { paths: ['pinned'] } });
            await client().deleteFile({ root: project, path: 'data' });
            expect(requests.filter(r => r.method !== 'GET').map(r => [r.method, r.url, r.body])).toEqual([
                ['PUT', '/api/repo-groups/group-app/files/content', { path: 'brief.md', contentBase64: 'aGk=' }],
                ['POST', '/api/repo-groups/group-app/files/move', { from: 'brief.md', to: 'b.md' }],
                ['POST', '/api/repo-groups/group-app/files/pin', { path: 'b.md', pinned: true }],
                ['DELETE', '/api/repo-groups/group-app/files?path=data', undefined],
            ]);
            await expect(client().searchFiles({ root: project, query: 'x', content: true })).rejects.toMatchObject({ code: Code.InvalidArgument });
        });
    });
});
