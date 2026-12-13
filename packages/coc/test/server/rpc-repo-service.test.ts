import * as http from 'http';
import type { AddressInfo } from 'net';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Code } from '@connectrpc/connect';
import { ChangeStage, FileStatus, RepoService, createCocClient, createCocTransport } from '@plusplusoneplusplus/coc-api';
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

    it('reports status from branch status and working-tree changes', async () => {
        routes['GET /api/workspaces/ws1/git/branch-status'] = { json: { name: 'main', isDetached: false, ahead: 2, behind: 1, trackingBranch: 'origin/main', hasUncommittedChanges: true } };
        routes['GET /api/workspaces/ws1/git/changes'] = { json: { changes: [
            { filePath: 'a.ts', status: 'M', stage: 'staged', additions: 3, deletions: 1 },
            { filePath: 'b.ts', oldPath: 'old.ts', status: 'R', stage: 'unstaged' },
            { filePath: 'n.txt', status: '?', stage: 'untracked' },
        ], repoState: { operation: 'rebase' }, untrackedTruncated: true } };
        const status = await client().getStatus({ repoId: 'ws1' });
        expect(status).toMatchObject({ branch: 'main', upstream: 'origin/main', ahead: 2, behind: 1, untrackedTruncated: true, operation: 'rebase' });
        expect(status.changes.map(c => [c.path, c.oldPath, c.status, c.stage, c.additions])).toEqual([
            ['a.ts', '', FileStatus.MODIFIED, ChangeStage.STAGED, 3],
            ['b.ts', 'old.ts', FileStatus.RENAMED, ChangeStage.UNSTAGED, 0],
            ['n.txt', '', FileStatus.UNTRACKED, ChangeStage.UNTRACKED, 0],
        ]);
    });

    it('reads working-tree, untracked and commit diffs', async () => {
        routes['GET /api/workspaces/ws1/git/changes/files/src/a%20b.ts/diff?stage=staged'] = { json: { diff: 'staged diff', truncated: true } };
        routes['GET /api/workspaces/ws1/git/changes/files/src/a%20b.ts/diff'] = { json: { diff: 'unstaged diff' } };
        routes['GET /api/repos/ws1/blob?path=n.txt'] = { json: { content: 'one\ntwo\n', encoding: 'utf-8', mimeType: 'text/plain' } };
        routes['GET /api/workspaces/ws1/git/commits/abcd123/files/b.ts/diff?oldPath=old.ts'] = { json: { diff: 'rename diff' } };
        const c = client();
        expect(await c.getDiff({ repoId: 'ws1', path: 'src/a b.ts', source: { case: 'stage', value: ChangeStage.STAGED } })).toMatchObject({ diff: 'staged diff', truncated: true });
        expect((await c.getDiff({ repoId: 'ws1', path: 'src/a b.ts', source: { case: 'stage', value: ChangeStage.UNSTAGED } })).diff).toBe('unstaged diff');
        expect((await c.getDiff({ repoId: 'ws1', path: 'n.txt', source: { case: 'stage', value: ChangeStage.UNTRACKED } })).diff)
            .toBe('--- /dev/null\n+++ b/n.txt\n@@ -0,0 +1,2 @@\n+one\n+two\n');
        expect((await c.getDiff({ repoId: 'ws1', path: 'b.ts', oldPath: 'old.ts', source: { case: 'commitSha', value: 'abcd123' } })).diff).toBe('rename diff');
    });

    it('pages history, reads a commit with its files, and lists branches', async () => {
        const commit = (n: number) => ({ hash: `${n}`.repeat(40).slice(0, 40), shortHash: `${n}`.repeat(7), subject: `c${n}`, author: 'Dev', date: '2026-12-13T01:00:00Z', parentHashes: [], body: '\nbody\n' });
        routes['GET /api/workspaces/ws1/git/commits?limit=3&skip=2'] = { json: { commits: [commit(1), commit(2), commit(3)], unpushedCount: 1 } };
        routes['GET /api/workspaces/ws1/git/commits?limit=51&skip=0&search=fix'] = { json: { commits: [commit(4)], unpushedCount: 0 } };
        routes['GET /api/workspaces/ws1/git/commits/abcd123'] = { json: commit(5) };
        routes['GET /api/workspaces/ws1/git/commits/abcd123/files'] = { json: { files: [{ path: 'a.ts', status: 'A', additions: 4, deletions: 0 }] } };
        routes['GET /api/workspaces/ws1/git/branches?type=remote&limit=500'] = { json: { remote: { branches: [
            { name: 'origin/main', isCurrent: false, isRemote: true, lastCommitSubject: 'x', lastCommitDate: '2 days ago' },
        ] } } };
        const c = client();
        const page = await c.listCommits({ repoId: 'ws1', pageSize: 2, pageToken: '2' });
        expect(page.commits.map(x => x.subject)).toEqual(['c1', 'c2']);
        expect(page.nextPageToken).toBe('4');
        expect(page.unpushedCount).toBe(1);
        expect(page.commits[0]).toMatchObject({ body: 'body', author: 'Dev' });
        expect(page.commits[0]?.committedAt).toBeDefined();
        const last = await c.listCommits({ repoId: 'ws1', query: 'fix' });
        expect(last.nextPageToken).toBe('');
        const detail = await c.getCommit({ repoId: 'ws1', sha: 'abcd123' });
        expect(detail.commit?.subject).toBe('c5');
        expect(detail.files.map(f => [f.path, f.status, f.additions])).toEqual([['a.ts', FileStatus.ADDED, 4]]);
        await expect(c.getCommit({ repoId: 'ws1', sha: '../x' })).rejects.toMatchObject({ code: Code.NotFound });
        const branches = await c.listBranches({ repoId: 'ws1', remote: true });
        expect(branches.branches.map(b => [b.name, b.remote, b.lastCommitAt])).toEqual([['origin/main', true, undefined]]);
    });

    it('commits with the trimmed message and maps a refused commit to InvalidArgument', async () => {
        routes['POST /api/workspaces/ws1/git/commit'] = { json: { hash: 'f00d', mode: 'staged', fileCount: 2 } };
        expect(await client().commit({ repoId: 'ws1', message: '  Fix it \n' })).toMatchObject({ sha: 'f00d', fileCount: 2 });
        expect(requests.at(-1)?.body).toEqual({ message: 'Fix it' });
        routes['POST /api/workspaces/ws1/git/commit'] = { status: 400, json: { error: 'nothing to commit' } };
        await expect(client().commit({ repoId: 'ws1', message: 'x' })).rejects.toMatchObject({ code: Code.InvalidArgument });
        await expect(client().commit({ repoId: 'ws1', message: ' ' })).rejects.toMatchObject({ code: Code.InvalidArgument });
    });
});
