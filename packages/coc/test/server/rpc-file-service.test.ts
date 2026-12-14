import * as http from 'http';
import type { AddressInfo } from 'net';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Code } from '@connectrpc/connect';
import { FileService, RootKind, createCocClient, createCocTransport } from '@plusplusoneplusplus/coc-api';
import { createRpcHandler } from '../../src/server/rpc/rpc-handler';
import { registerFileService } from '../../src/server/rpc/file-service';
import type { RepoTreeService } from '../../src/server/repos/tree-service';
import type { ProjectFileOps } from '../../src/server/workspaces/project-file-ops';

/** Notes roots (repo and project file roots: rpc-file-service-roots.test.ts). Canned REST answers keyed by `METHOD path?query`; anything else is a 404. */
type Reply = { status?: number; json?: unknown; raw?: { type: string; body: Buffer } };
type Routes = Record<string, Reply>;

describe('Connect RPC: FileService', () => {
    let routes: Routes;
    let requests: { method: string; url: string; body: unknown }[];
    let restServer: http.Server;
    let rpcServer: http.Server;
    let baseUrl: string;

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
        const handleRpc = createRpcHandler(router => registerFileService(router, {
            getLocalBaseUrl: () => restUrl,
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
        const tree = { tree: [
            { name: 'Plans', path: 'Plans', type: 'notebook', children: [
                { name: 'Launch.md', path: 'Plans/Launch.md', type: 'page', lastModifiedAt: '2026-12-14T09:00:00.000Z' },
            ] },
            { name: 'Todo.md', path: 'Todo.md', type: 'page' },
        ] };

        it('lists the tree flat or one folder, and reads pages with their mtime as revision', async () => {
            routes['GET /api/workspaces/ws1/notes/tree?root=docs'] = { json: tree };
            routes['GET /api/workspaces/ws1/notes/content?path=Todo.md&root=docs'] = { json: { content: '- a', mtime: 1765700000000 } };
            expect((await client().listFiles({ root: notes })).files.map(f => [f.path, f.isDir])).toEqual([['Plans', true], ['Todo.md', false]]);
            expect((await client().listFiles({ root: notes, recursive: true })).files.map(f => f.path)).toEqual(['Plans', 'Plans/Launch.md', 'Todo.md']);
            expect((await client().listFiles({ root: notes, path: 'Plans' })).files.map(f => f.path)).toEqual(['Plans/Launch.md']);
            await expect(client().listFiles({ root: notes, path: 'Todo.md' })).rejects.toMatchObject({ code: Code.NotFound });
            expect(await client().getFile({ root: notes, path: 'Todo.md' })).toMatchObject({ content: '- a', mimeType: 'text/markdown', file: { revision: '1765700000000' } });
        });

        it('creates folders and pages, writes with a revision check, moves, orders and deletes', async () => {
            routes['POST /api/workspaces/ws1/notes/page'] = { status: 201, json: { path: 'Trips/Kyoto.md', type: 'page' } };
            routes['PUT /api/workspaces/ws1/notes/content'] = { json: { mtime: 42 } };
            routes['PATCH /api/workspaces/ws1/notes/path'] = { json: { newPath: 'Travel/Kyoto.md' } };
            routes['PUT /api/workspaces/ws1/notes/order'] = { json: {} };
            routes['DELETE /api/workspaces/ws1/notes/path?path=Travel&root=docs'] = { json: {} };
            expect((await client().createFile({ root: notes, path: 'Trips/Kyoto.md', content: '# Kyoto' })).file).toMatchObject({ path: 'Trips/Kyoto.md', revision: '42' });
            await client().createFile({ root: notes, path: 'Trips', isDir: true });
            await client().updateFile({ root: notes, path: 'Trips/Kyoto.md', content: '# K', baseRevision: '42', updateMask: { paths: ['content'] } });
            const moved = await client().updateFile({ root: notes, path: 'Trips/Kyoto.md', file: { path: 'Travel/Kyoto.md' }, updateMask: { paths: ['path'] } });
            expect(moved.file?.path).toBe('Travel/Kyoto.md');
            await client().updateFile({ root: notes, path: 'Travel', file: { order: ['Kyoto.md'] }, updateMask: { paths: ['order'] } });
            await client().deleteFile({ root: notes, path: 'Travel' });
            expect(requests.map(r => [r.method, r.url.split('?')[0], r.body])).toEqual([
                ['POST', '/api/workspaces/ws1/notes/page', { path: 'Trips/Kyoto.md', type: 'page', root: 'docs' }],
                ['PUT', '/api/workspaces/ws1/notes/content', { path: 'Trips/Kyoto.md', content: '# Kyoto', root: 'docs' }],
                ['POST', '/api/workspaces/ws1/notes/page', { path: 'Trips', type: 'notebook', root: 'docs' }],
                ['PUT', '/api/workspaces/ws1/notes/content', { path: 'Trips/Kyoto.md', content: '# K', expectedMtime: 42, root: 'docs' }],
                ['PATCH', '/api/workspaces/ws1/notes/path', { oldPath: 'Trips/Kyoto.md', newPath: 'Travel/Kyoto.md', root: 'docs' }],
                ['PUT', '/api/workspaces/ws1/notes/order', { parentPath: 'Travel', order: ['Kyoto.md'], root: 'docs' }],
                ['DELETE', '/api/workspaces/ws1/notes/path', undefined],
            ]);
        });

        it('maps a stale write to Aborted and a taken path to AlreadyExists', async () => {
            routes['PUT /api/workspaces/ws1/notes/content'] = { status: 409, json: { error: 'conflict' } };
            routes['POST /api/workspaces/ws1/notes/page'] = { status: 409, json: { error: 'exists' } };
            await expect(client().updateFile({ root: notes, path: 'a.md', content: 'x', baseRevision: '1', updateMask: { paths: ['content'] } }))
                .rejects.toMatchObject({ code: Code.Aborted });
            await expect(client().createFile({ root: notes, path: 'a.md' })).rejects.toMatchObject({ code: Code.AlreadyExists });
        });

        it('splits search into name and text matches', async () => {
            routes['GET /api/workspaces/ws1/notes/search?q=launch&root=docs'] = { json: { results: [
                { path: 'Plans/Launch.md', matches: [{ line: 0, text: 'Launch.md' }, { line: 3, text: 'We launch Monday' }] },
            ] } };
            expect((await client().searchFiles({ root: notes, query: 'launch' })).results.map(r => [r.path, r.line])).toEqual([['Plans/Launch.md', 0]]);
            const text = await client().searchFiles({ root: notes, query: 'launch', content: true });
            expect(text.results.map(r => [r.line, r.text, r.highlights[0]?.start])).toEqual([[3, 'We launch Monday', 3]]);
        });
    });
});
