import * as http from 'http';
import type { AddressInfo } from 'net';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Code } from '@connectrpc/connect';
import {
    AutoMergeState, CheckState, ChecksState, Mergeability, PullRequestFilter, PullRequestService, PullRequestState, ReviewVote,
    createCocClient, createCocTransport,
} from '@plusplusoneplusplus/coc-api';
import { createRpcHandler } from '../../src/server/rpc/rpc-handler';
import { registerPullRequestService } from '../../src/server/rpc/pull-request-service';

/** Canned REST answers keyed by `METHOD path?query`; anything else is a 404. */
type Routes = Record<string, { status?: number; json: unknown }>;

describe('Connect RPC: PullRequestService', () => {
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
                const text = typeof hit?.json === 'string';
                res.writeHead(hit?.status ?? (hit ? 200 : 404), { 'content-type': text ? 'text/plain' : 'application/json' });
                res.end(text ? hit!.json as string : JSON.stringify(hit ? hit.json : { error: 'Workspace not found' }));
            });
        });
        await new Promise<void>(resolve => restServer.listen(0, '127.0.0.1', resolve));
        const restUrl = `http://127.0.0.1:${(restServer.address() as AddressInfo).port}`;
        const handleRpc = createRpcHandler(router => registerPullRequestService(router, { getLocalBaseUrl: () => restUrl, resolveOriginId: async id => `origin-${id}` }));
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

    const client = () => createCocClient(PullRequestService, createCocTransport({ baseUrl }));

    const P = '/api/origins/origin-ws1/pull-requests';
    const pr = (number: number, extra: Record<string, unknown> = {}) => ({
        number, title: `PR ${number}`, status: 'open', isDraft: false, url: `https://github.com/acme/app/pull/${number}`,
        author: { id: 7, displayName: 'Dev', login: 'dev' }, sourceBranch: 'feat', targetBranch: 'main',
        createdAt: '2026-12-01T00:00:00Z', updatedAt: '2026-12-02T00:00:00Z', labels: ['api'], ...extra,
    });

    it('lists pull requests a page at a time with summary fields only', async () => {
        routes[`GET ${P}?workspaceId=ws1&status=open&scope=mine&top=3&skip=0`] = { json: { pullRequests: [pr(3, { description: 'x' }), pr(2, { isDraft: true }), pr(1)] } };
        const first = await client().listPullRequests({ repoId: 'ws1', mine: true, pageSize: 2 });
        expect(first.pullRequests.map(p => [p.number, p.state, p.repo, p.author?.login])).toEqual([
            [3, PullRequestState.OPEN, 'acme/app', 'dev'], [2, PullRequestState.DRAFT, 'acme/app', 'dev'],
        ]);
        expect(first.pullRequests[0]?.description).toBe('');
        expect(first.nextPageToken).toBe('2');
        await expect(client().listPullRequests({ repoId: '' })).rejects.toMatchObject({ code: Code.InvalidArgument });
    });

    it('filters merged and titles locally', async () => {
        routes[`GET ${P}?workspaceId=ws1&status=closed&scope=all&top=100&skip=0`] = { json: { pullRequests: [
            pr(5, { status: 'merged', title: 'Fix login' }), pr(4, { status: 'closed', title: 'Fix logout' }), pr(3, { status: 'merged', title: 'Docs' }),
        ] } };
        const merged = await client().listPullRequests({ repoId: 'ws1', filter: PullRequestFilter.MERGED, query: 'fix' });
        expect(merged.pullRequests.map(p => p.number)).toEqual([5]);
        expect(merged.nextPageToken).toBe('');
    });

    it('reads one pull request with reviewers, mergeability and auto-merge', async () => {
        routes[`GET ${P}/3?workspaceId=ws1`] = { json: pr(3, {
            description: '## Body', headSha: 'h', baseSha: 'b', mergeability: { state: 'conflicting' },
            reviewers: [{ identity: { id: 'r', displayName: 'Rev' }, vote: 'approved', isRequired: true }],
            autoMerge: { enabled: true, state: 'blocked', mergeMethod: 'squash', blockedReason: 'failing-checks' },
        }) };
        const { pullRequest } = await client().getPullRequest({ repoId: 'ws1', number: 3 });
        expect(pullRequest).toMatchObject({ repoId: 'ws1', description: '## Body', headSha: 'h', mergeability: Mergeability.CONFLICTING });
        expect(pullRequest?.reviewers.map(r => [r.person?.name, r.vote, r.required])).toEqual([['Rev', ReviewVote.APPROVED, true]]);
        expect(pullRequest?.autoMerge).toMatchObject({ state: AutoMergeState.BLOCKED, mergeMethod: 'squash', blockedReason: 'failing-checks' });
        await expect(client().getPullRequest({ repoId: 'ws1', number: 0 })).rejects.toMatchObject({ code: Code.InvalidArgument });
        await expect(client().getPullRequest({ repoId: 'ws1', number: 9 })).rejects.toMatchObject({ code: Code.NotFound });
    });

    it('lists commits, checks with their combined state, and review threads', async () => {
        routes[`GET ${P}/3/commits?workspaceId=ws1`] = { json: { commits: [{ id: 'abcdef123', message: 'Subject\n\nBody', author: { id: 1, displayName: 'Dev' }, authoredAt: '2026-12-01T00:00:00Z' }] } };
        routes[`GET ${P}/3/checks?workspaceId=ws1&force=true`] = { json: { checks: [
            { id: 'a', name: 'lint', status: 'success' }, { id: 'b', name: 'test', status: 'running', detailsUrl: 'https://ci/b' },
        ] } };
        routes[`GET ${P}/3/threads?workspaceId=ws1`] = { json: { threads: [
            { id: 11, status: 'resolved', comments: [{ id: 1, body: 'nit', author: { id: 2, displayName: 'Rev' } }], threadContext: { filePath: 'a.ts', line: 4, side: 'left' } },
            { id: 12, status: 'active', comments: [] },
        ] } };
        const commits = await client().listPullRequestCommits({ repoId: 'ws1', number: 3 });
        expect(commits.commits[0]).toMatchObject({ sha: 'abcdef123', shortSha: 'abcdef1', subject: 'Subject' });
        const checks = await client().listPullRequestChecks({ repoId: 'ws1', number: 3, refresh: true });
        expect(checks.checks.map(c => [c.name, c.state, c.url])).toEqual([['lint', CheckState.SUCCESS, ''], ['test', CheckState.RUNNING, 'https://ci/b']]);
        expect(checks.state).toBe(ChecksState.PENDING);
        const threads = await client().listReviewThreads({ repoId: 'ws1', number: 3 });
        expect(threads.threads.map(t => [t.id, t.resolved, t.path, t.startLine, t.endLine, t.onOldSide, t.comments.length])).toEqual([
            ['11', true, 'a.ts', 4, 4, true, 1], ['12', false, '', 0, 0, false, 0],
        ]);
    });

    it('reads the whole diff as text and one file\'s diff, and sets auto-merge', async () => {
        routes[`GET ${P}/3/diff?workspaceId=ws1`] = { json: 'diff --git a/x b/x\n' };
        routes[`GET ${P}/3/diff/files/src/a%20b.ts?workspaceId=ws1`] = { json: { diff: '@@ -1 +1 @@\n' } };
        routes[`POST ${P}/3/auto-merge`] = { json: { enabled: true } };
        expect((await client().getPullRequestDiff({ repoId: 'ws1', number: 3 })).diff).toBe('diff --git a/x b/x\n');
        expect((await client().getPullRequestDiff({ repoId: 'ws1', number: 3, path: 'src/a b.ts' })).diff).toBe('@@ -1 +1 @@\n');
        await client().setAutoMerge({ repoId: 'ws1', number: 3, enabled: true, mergeMethod: 'squash' });
        expect(requests.at(-1)?.body).toEqual({ workspaceId: 'ws1', enabled: true, mergeMethod: 'squash' });
    });
});
