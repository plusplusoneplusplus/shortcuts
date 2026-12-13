import * as http from 'http';
import type { AddressInfo } from 'net';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Code } from '@connectrpc/connect';
import { RepoService, createCocClient, createCocTransport } from '@plusplusoneplusplus/coc-api';
import { createRpcHandler } from '../../src/server/rpc/rpc-handler';
import { registerRepoService } from '../../src/server/rpc/repo-service';

/** Canned REST answers keyed by `METHOD path?query`; anything else is a 404. */
type Routes = Record<string, { status?: number; json: unknown }>;

describe('Connect RPC: RepoService', () => {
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
                res.writeHead(hit?.status ?? (hit ? 200 : 404), { 'content-type': 'application/json' });
                res.end(JSON.stringify(hit ? hit.json : { error: 'Workspace not found' }));
            });
        });
        await new Promise<void>(resolve => restServer.listen(0, '127.0.0.1', resolve));
        const restUrl = `http://127.0.0.1:${(restServer.address() as AddressInfo).port}`;
        const handleRpc = createRpcHandler(router => registerRepoService(router, { getLocalBaseUrl: () => restUrl }));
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

    const client = () => createCocClient(RepoService, createCocTransport({ baseUrl }));

    it('lists folders, reads files and maps unknown repos to NotFound', async () => {
        routes['GET /api/repos/ws1/tree?path=src'] = { json: { entries: [
            { name: 'lib', type: 'dir', path: 'src/lib' }, { name: 'a.ts', type: 'file', size: 12, path: 'src/a.ts' },
        ], truncated: true } };
        routes['GET /api/repos/ws1/blob?path=logo.png'] = { json: { content: 'iVBO', encoding: 'base64', mimeType: 'image/png' } };
        const files = await client().listFiles({ repoId: 'ws1', path: 'src' });
        expect(files.entries.map(e => [e.path, e.isDir, e.size])).toEqual([['src/lib', true, 0n], ['src/a.ts', false, 12n]]);
        expect(files.truncated).toBe(true);
        expect(await client().readFile({ repoId: 'ws1', path: 'logo.png' })).toMatchObject({ content: 'iVBO', binary: true, mimeType: 'image/png' });
        await expect(client().listFiles({ repoId: 'missing', path: '' })).rejects.toMatchObject({ code: Code.NotFound });
        await expect(client().readFile({ repoId: '', path: 'x' })).rejects.toMatchObject({ code: Code.InvalidArgument });
    });

    it('turns file and text search offsets into code point ranges', async () => {
        routes['GET /api/repos/ws1/search?q=srv&limit=50'] = { json: { results: [{ path: 'src/server.ts', score: 9, indices: [0, 4, 5] }] } };
        routes['GET /api/repos/ws1/search/content?q=x&caseSensitive=true&limit=500'] = { json: { matches: [
            { path: 'a.ts', line: 3, text: '😀 x = x', startColumn: 3, endColumn: 4 },
            { path: 'a.ts', line: 3, text: '😀 x = x', startColumn: 7, endColumn: 8 },
            { path: 'b.ts', line: 1, text: 'x', startColumn: 0, endColumn: 1 },
        ], truncated: true } };
        const found = await client().findFiles({ repoId: 'ws1', query: 'srv' });
        expect(found.files[0]?.highlights.map(h => [h.start, h.length])).toEqual([[0, 1], [4, 2]]);
        const text = await client().searchText({ repoId: 'ws1', query: 'x', caseSensitive: true, limit: 900 });
        expect(text.matches.map(m => [m.path, m.line, m.highlights.map(h => [h.start, h.length])])).toEqual([
            ['a.ts', 3, [[2, 1], [6, 1]]], ['b.ts', 1, [[0, 1]]],
        ]);
        expect(text.truncated).toBe(true);
        await expect(client().searchText({ repoId: 'ws1', query: '' })).rejects.toMatchObject({ code: Code.InvalidArgument });
    });
});
