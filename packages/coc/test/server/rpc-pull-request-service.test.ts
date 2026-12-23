import * as http from 'http';
import type { AddressInfo } from 'net';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Code } from '@connectrpc/connect';
import { GitHubRateLimitError } from '@plusplusoneplusplus/coc-native';
import {
    AutoMergeState, CheckState, ChecksState, Mergeability, PullRequestFilter, PullRequestService, PullRequestState, ReviewEvent, ReviewThreadKind, ReviewVote,
    createCocClient, createCocTransport,
} from '@plusplusoneplusplus/coc-api';
import { createRpcHandler } from '../../src/server/rpc/rpc-handler';
import { registerPullRequestService } from '../../src/server/rpc/pull-request-service';
import { PullRequestRouteError, type PullRequestActions } from '../../src/server/repos/pr-routes';

/** Canned REST answers keyed by `METHOD path?query`; anything else is a 404. */
type Routes = Record<string, { status?: number; json: unknown }>;

describe('Connect RPC: PullRequestService', () => {
    let rpcServer: http.Server;
    let baseUrl: string;
    let actions: PullRequestActions;
    let actionCalls: unknown[][];
    /** What each fake pull request action answers, by name. */
    let answers: Record<string, unknown>;

    beforeEach(async () => {
        actionCalls = [];
        answers = {};
        const answer = (name: string) => async (...args: unknown[]) => {
            actionCalls.push([name, ...args.filter(a => !(a instanceof AbortSignal))]);
            if (args[0] !== 'ws1') {throw new PullRequestRouteError(404, `Repo ${String(args[0])} not found`);}
            if (name === 'get' && args[1] !== '3') {throw new PullRequestRouteError(404, 'Pull request not found');}
            return answers[name];
        };
        actions = {
            threads: answer('threads'), reviewers: answer('reviewers'), commits: answer('commits'), checks: answer('checks'),
            setAutoMerge: answer('setAutoMerge'), list: answer('list'), get: answer('get'), diff: answer('diff'), fileDiff: answer('fileDiff'),
            submitReview: answer('submitReview'), createReviewThread: answer('createReviewThread'), replyToThread: answer('replyToThread'),
            setThreadResolved: answer('setThreadResolved'), setThreadStatus: answer('setThreadStatus'),
            setReviewerRequired: answer('setReviewerRequired'), checkLog: answer('checkLog'), merge: answer('merge'),
            viewerIsAuthor: answer('viewerIsAuthor'), forCommit: answer('forCommit'),
        } as PullRequestActions;
        const handleRpc = createRpcHandler(router => registerPullRequestService(router, { actions }));
        rpcServer = http.createServer((req, res) => { if (!handleRpc(req, res)) { res.writeHead(404); res.end(); } });
        await new Promise<void>(resolve => rpcServer.listen(0, '127.0.0.1', resolve));
        baseUrl = `http://127.0.0.1:${(rpcServer.address() as AddressInfo).port}`;
    });

    afterEach(async () => {
        rpcServer.closeAllConnections();
        await new Promise<void>(resolve => rpcServer.close(() => resolve()));
    });

    const client = () => createCocClient(PullRequestService, createCocTransport({ baseUrl }));

    const pr = (number: number, extra: Record<string, unknown> = {}) => ({
        number, title: `PR ${number}`, status: 'open', isDraft: false, url: `https://github.com/acme/app/pull/${number}`,
        author: { id: 7, displayName: 'Dev', login: 'dev' }, sourceBranch: 'feat', targetBranch: 'main',
        createdAt: '2026-12-01T00:00:00Z', updatedAt: '2026-12-02T00:00:00Z', labels: ['api'], ...extra,
    });

    it('lists pull requests a page at a time with summary fields only', async () => {
        answers.list = { pullRequests: [pr(3, { description: 'x' }), pr(2, { isDraft: true }), pr(1)], total: 3, fetchedAt: Date.parse('2026-12-03T00:00:00Z') };
        const first = await client().listPullRequests({ repoId: 'ws1', mine: true, pageSize: 2 });
        expect(first.pullRequests.map(p => [p.number, p.state, p.repo, p.author?.login])).toEqual([
            [3, PullRequestState.OPEN, 'acme/app', 'dev'], [2, PullRequestState.DRAFT, 'acme/app', 'dev'],
        ]);
        expect(first.pullRequests[0]?.description).toBe('');
        expect(first.nextPageToken).toBe('2');
        expect(first.fetchedAt).toBeDefined();
        expect(actionCalls).toEqual([['list', 'ws1', { status: 'open', scope: 'mine', top: 3, skip: 0, force: false }]]);
        await expect(client().listPullRequests({ repoId: '' })).rejects.toMatchObject({ code: Code.InvalidArgument });
    });

    it('filters merged and titles locally', async () => {
        answers.list = { pullRequests: [
            pr(5, { status: 'merged', title: 'Fix login' }), pr(4, { status: 'closed', title: 'Fix logout' }), pr(3, { status: 'merged', title: 'Docs' }),
        ], total: 3, fetchedAt: 0 };
        const merged = await client().listPullRequests({ repoId: 'ws1', filter: PullRequestFilter.MERGED, query: 'fix' });
        expect(merged.pullRequests.map(p => p.number)).toEqual([5]);
        expect(merged.nextPageToken).toBe('');
        expect(actionCalls).toEqual([['list', 'ws1', { status: 'closed', scope: 'all', top: 100, skip: 0, force: false }]]);
    });

    it('reads one pull request with reviewers, mergeability and auto-merge', async () => {
        answers.get = pr(3, {
            description: '## Body', headSha: 'h', baseSha: 'b', mergeability: { state: 'conflicting' },
            reviewers: [{ identity: { id: 'r', displayName: 'Rev' }, vote: 'approved', isRequired: true }],
            autoMerge: { enabled: true, state: 'blocked', mergeMethod: 'squash', blockedReason: 'failing-checks' },
        });
        const { pullRequest } = await client().getPullRequest({ repoId: 'ws1', number: 3 });
        expect(pullRequest).toMatchObject({ repoId: 'ws1', description: '## Body', headSha: 'h', mergeability: Mergeability.CONFLICTING });
        expect(pullRequest?.reviewers.map(r => [r.person?.name, r.vote, r.required])).toEqual([['Rev', ReviewVote.APPROVED, true]]);
        expect(pullRequest?.autoMerge).toMatchObject({ state: AutoMergeState.BLOCKED, mergeMethod: 'squash', blockedReason: 'failing-checks' });
        await expect(client().getPullRequest({ repoId: 'ws1', number: 0 })).rejects.toMatchObject({ code: Code.InvalidArgument });
        await expect(client().getPullRequest({ repoId: 'ws1', number: 9 })).rejects.toMatchObject({ code: Code.NotFound });
    });

    it('reports GitHub rate limits on detail, checks and diff as resource exhausted', async () => {
        const limited = new GitHubRateLimitError(Date.parse('2030-01-01T00:00:00Z'));
        const fail = async () => { throw limited; };
        actions.get = fail;
        actions.checks = fail;
        actions.diff = fail;
        for (const call of [
            () => client().getPullRequest({ repoId: 'ws1', number: 3 }),
            () => client().listPullRequestChecks({ repoId: 'ws1', number: 3 }),
            () => client().getPullRequestDiff({ repoId: 'ws1', number: 3 }),
        ]) {
            await expect(call()).rejects.toMatchObject({ code: Code.ResourceExhausted, rawMessage: limited.message });
        }
    });

    it('lists commits, checks with their combined state, reviewers, and review threads', async () => {
        answers.commits = { commits: [{ id: 'abcdef123', message: 'Subject\n\nBody', author: { id: 1, displayName: 'Dev' }, authoredAt: '2026-12-01T00:00:00Z' }] };
        answers.checks = { checks: [
            { id: 'a', name: 'lint', status: 'success', source: 'check' },
            { id: 'b', name: 'test', status: 'running', source: 'status', detailsUrl: 'https://ci/b', startedAt: '2026-12-01T00:00:00Z' },
        ] };
        answers.reviewers = { reviewers: [{ identity: { id: 'r', displayName: 'Rev', login: 'rev' }, vote: 'waiting-for-author', isRequired: false }] };
        answers.threads = { threads: [
            { id: 11, status: 'resolved', createdAt: '2026-12-01T00:00:00Z', comments: [{ id: 1, body: 'nit', author: { id: 2, displayName: 'Rev' } }], threadContext: { filePath: 'a.ts', line: 4, side: 'left' } },
            { id: 12, status: 'closed', comments: [] },
        ] };
        const commits = await client().listPullRequestCommits({ repoId: 'ws1', number: 3 });
        expect(commits.commits[0]).toMatchObject({ sha: 'abcdef123', shortSha: 'abcdef1', subject: 'Subject' });
        const checks = await client().listPullRequestChecks({ repoId: 'ws1', number: 3, refresh: true });
        expect(checks.checks.map(c => [c.name, c.state, c.url, c.source, Boolean(c.startedAt)])).toEqual([
            ['lint', CheckState.SUCCESS, '', 'check', false], ['test', CheckState.RUNNING, 'https://ci/b', 'status', true],
        ]);
        expect(checks.state).toBe(ChecksState.PENDING);
        const reviewers = await client().listReviewers({ repoId: 'ws1', number: 3, refresh: true });
        expect(reviewers.reviewers.map(r => [r.person?.login, r.vote, r.required])).toEqual([['rev', ReviewVote.WAITING_FOR_AUTHOR, false]]);
        const threads = await client().listReviewThreads({ repoId: 'ws1', number: 3 });
        expect(threads.threads.map(t => [t.id, t.resolved, t.status, t.path, t.startLine, t.endLine, t.onOldSide, t.comments.length, Boolean(t.createdAt)])).toEqual([
            ['11', true, 'resolved', 'a.ts', 4, 4, true, 1, true], ['12', true, 'closed', '', 0, 0, false, 0, false],
        ]);
        expect(actionCalls).toEqual([
            ['commits', 'ws1', '3'], ['checks', 'ws1', '3', true], ['reviewers', 'ws1', '3', true], ['threads', 'ws1', '3'],
        ]);
        await expect(client().listReviewThreads({ repoId: 'nope', number: 3 })).rejects.toMatchObject({ code: Code.NotFound });
    });

    it('reads the whole diff as text and one file\'s diff, and sets auto-merge', async () => {
        answers.diff = 'diff --git a/x b/x\n';
        answers.fileDiff = { diff: '@@ -1 +1 @@\n', fullContextUnavailable: true, fullContextUnavailableReason: 'no clone' };
        expect((await client().getPullRequestDiff({ repoId: 'ws1', number: 3 })).diff).toBe('diff --git a/x b/x\n');
        const file = await client().getPullRequestDiff({ repoId: 'ws1', number: 3, path: 'src/a b.ts', fullContext: true });
        expect(file).toMatchObject({ diff: '@@ -1 +1 @@\n', fullContextUnavailable: true, fullContextUnavailableReason: 'no clone' });
        expect(actionCalls).toContainEqual(['fileDiff', 'ws1', '3', 'src/a b.ts', true]);
        await client().setAutoMerge({ repoId: 'ws1', number: 3, enabled: true, mergeMethod: 'squash' });
        expect(actionCalls.at(-1)).toEqual(['setAutoMerge', 'ws1', '3', true, 'squash']);
    });
    it('submits a review with line comments in the provider shape', async () => {
        answers.submitReview = { id: '77', url: 'https://github.com/acme/app/pull/3#pullrequestreview-77' };
        const res = await client().submitReview({
            repoId: 'ws1', number: 3, event: ReviewEvent.APPROVE, body: 'LGTM',
            comments: [
                { position: { path: '/src/a.ts', endLine: 4 }, body: 'nit' },
                { position: { path: 'src/b.ts', startLine: 2, endLine: 6, onOldSide: true }, body: 'range' },
            ],
        });
        expect(res).toMatchObject({ reviewId: '77', url: 'https://github.com/acme/app/pull/3#pullrequestreview-77' });
        expect(actionCalls).toEqual([['submitReview', 'ws1', '3', {
            event: 'approve', body: 'LGTM', comments: [
                { filePath: 'src/a.ts', endLine: 4, startLine: 4, side: 'right', body: 'nit' },
                { filePath: 'src/b.ts', endLine: 6, startLine: 2, side: 'left', body: 'range' },
            ],
        }]]);
        await expect(client().submitReview({ repoId: 'ws1', number: 3 })).rejects.toMatchObject({ code: Code.InvalidArgument });
        // No body: an Azure DevOps "wait for author" vote; GitHub's adapter refuses it itself.
        await client().submitReview({ repoId: 'ws1', number: 3, event: ReviewEvent.REQUEST_CHANGES });
        expect(actionCalls[1]).toEqual(['submitReview', 'ws1', '3', { event: 'request-changes', body: '', comments: [] }]);
        expect(actionCalls).toHaveLength(2);
    });

    it('creates, replies to and resolves review threads', async () => {
        answers.createReviewThread = { id: 41, status: 'active', comments: [{ id: 41, body: 'hi', author: { id: 1, login: 'me' } }], threadContext: { filePath: 'src/a.ts', line: 3, side: 'right' } };
        const { thread } = await client().createReviewComment({ repoId: 'ws1', number: 3, body: 'hi', position: { path: 'src/a.ts', endLine: 3 } });
        expect([thread?.id, thread?.path, thread?.startLine, thread?.comments[0]?.author?.login]).toEqual(['41', 'src/a.ts', 3, 'me']);
        expect([thread?.kind, thread?.canReply, thread?.canResolve]).toEqual([ReviewThreadKind.DISCUSSION, true, true]);
        answers.threads = { threads: [{ id: 'review-9', kind: 'review-summary', canReply: false, canResolve: false, comments: [{ id: 'review-9', body: 'Split this' }] }] };
        const [summary] = (await client().listReviewThreads({ repoId: 'ws1', number: 3 })).threads;
        expect([summary?.id, summary?.kind, summary?.canReply, summary?.canResolve]).toEqual(['review-9', ReviewThreadKind.REVIEW_SUMMARY, false, false]);
        actionCalls.pop();
        answers.replyToThread = { id: 42, body: 'ok', createdAt: new Date('2026-12-01T00:00:00Z') };
        const { comment } = await client().createReviewComment({ repoId: 'ws1', number: 3, parentId: '41', body: 'ok' });
        expect([comment?.id, comment?.body, comment?.createdAt?.seconds]).toEqual(['42', 'ok', BigInt(Date.parse('2026-12-01T00:00:00Z') / 1000)]);
        await client().updateReviewThread({ repoId: 'ws1', number: 3, thread: { id: '41', resolved: true }, updateMask: { paths: ['resolved'] } });
        await client().updateReviewThread({ repoId: 'ws1', number: 3, thread: { id: '41', status: 'wont-fix' }, updateMask: { paths: ['status'] } });
        expect(actionCalls.slice(1)).toEqual([
            ['replyToThread', 'ws1', '3', '41', 'ok'],
            ['setThreadStatus', 'ws1', '3', '41', 'resolved'],
            ['setThreadStatus', 'ws1', '3', '41', 'wont-fix'],
        ]);
        await expect(client().updateReviewThread({ repoId: 'ws1', number: 3, thread: { id: '41', status: 'done' }, updateMask: { paths: ['status'] } })).rejects.toMatchObject({ code: Code.InvalidArgument });
        answers.threads = { threads: [{ id: 5, status: 'by-design', comments: [] }, { id: 6, status: 'pending', comments: [] }] };
        const states = (await client().listReviewThreads({ repoId: 'ws1', number: 3 })).threads.map(t => [t.status, t.resolved]);
        expect(states).toEqual([['by-design', true], ['pending', false]]);
        await expect(client().updateReviewThread({ repoId: 'ws1', number: 3, thread: { id: '41', resolved: true } })).rejects.toMatchObject({ code: Code.InvalidArgument });
        await expect(client().updateReviewThread({ repoId: 'ws1', number: 3, thread: { id: '41' }, updateMask: { paths: ['body'] } })).rejects.toMatchObject({ code: Code.InvalidArgument });
        await expect(client().createReviewComment({ repoId: 'ws1', number: 3, parentId: '41', body: ' ' })).rejects.toMatchObject({ code: Code.InvalidArgument });
    });

    it('flags the reviewer who is the server account by id (Azure DevOps) or login (GitHub)', async () => {
        actions.viewer = async (...args: unknown[]) => { actionCalls.push(['viewer', ...args]); return answers.viewer as never; };
        answers.reviewers = { reviewers: [
            { identity: { id: 'AAA-guid', displayName: 'Me' }, vote: 'waiting-for-author' },
            { identity: { id: 'bbb', displayName: 'Other', login: 'other' }, vote: 'approved' },
        ] };
        answers.viewer = { id: 'aaa-GUID' };
        let res = await client().listReviewers({ repoId: 'ws1', number: 3 });
        expect(res.reviewers.map(r => [r.person?.name, r.isViewer])).toEqual([['Me', true], ['Other', false]]);
        answers.viewer = { login: 'Other' };
        res = await client().listReviewers({ repoId: 'ws1', number: 3 });
        expect(res.reviewers.map(r => r.isViewer)).toEqual([false, true]);
        answers.viewer = undefined;
        res = await client().listReviewers({ repoId: 'ws1', number: 3 });
        expect(res.reviewers.map(r => r.isViewer)).toEqual([false, false]);
        answers.get = pr(3, { reviewers: [{ identity: { id: 'aaa-guid', displayName: 'Me' }, vote: 'approved' }] });
        answers.viewer = { id: 'AAA-GUID' };
        const detail = await client().getPullRequest({ repoId: 'ws1', number: 3 });
        expect(detail.pullRequest?.reviewers.map(r => r.isViewer)).toEqual([true]);
        expect(actionCalls).toContainEqual(['viewer', 'ws1', '3']);
    });

    it('marks a reviewer required or optional', async () => {
        answers.setReviewerRequired = { identity: { id: 'u1', displayName: 'Ann' }, vote: 'approved', isRequired: true };
        const { reviewer } = await client().updateReviewer({ repoId: 'ws1', number: 3, reviewerId: 'u1', required: true });
        expect([reviewer?.person?.name, reviewer?.required]).toEqual(['Ann', true]);
        expect(actionCalls).toEqual([['setReviewerRequired', 'ws1', '3', 'u1', true]]);
        await expect(client().updateReviewer({ repoId: 'ws1', number: 3, reviewerId: ' ', required: true })).rejects.toMatchObject({ code: Code.InvalidArgument });
    });

    it('passes the extra Azure DevOps votes through', async () => {
        answers.submitReview = { id: '' };
        await client().submitReview({ repoId: 'ws1', number: 3, event: ReviewEvent.APPROVE_WITH_SUGGESTIONS });
        await client().submitReview({ repoId: 'ws1', number: 3, event: ReviewEvent.RESET_VOTE });
        expect(actionCalls.map(c => (c[3] as { event: string }).event)).toEqual(['approve-with-suggestions', 'reset-vote']);
    });

    it('reads a check log tail, clamping tail_lines', async () => {
        answers.checkLog = { lines: ['a', 'b'], totalLines: 900, step: 'Linux tests', url: 'https://x' };
        expect(await client().getCheckLog({ repoId: 'ws1', number: 3, checkId: 'check-9' })).toMatchObject({ lines: ['a', 'b'], totalLines: 900, step: 'Linux tests', url: 'https://x' });
        await client().getCheckLog({ repoId: 'ws1', number: 3, checkId: 'check-9', tailLines: 99_999 });
        expect(actionCalls).toEqual([['checkLog', 'ws1', '3', 'check-9', 200], ['checkLog', 'ws1', '3', 'check-9', 5000]]);
        await expect(client().getCheckLog({ repoId: 'ws1', number: 3, checkId: '' })).rejects.toMatchObject({ code: Code.InvalidArgument });
    });

    it('lists the pull requests that contain a commit, and says so when it cannot look', async () => {
        answers.forCommit = { pullRequests: [pr(9, { status: 'merged' }), pr(4)] };
        const found = await client().listCommitPullRequests({ repoId: 'ws1', sha: 'abc1234' });
        expect(found.pullRequests.map(p => [p.number, p.state, p.repoId])).toEqual([[9, PullRequestState.MERGED, 'ws1'], [4, PullRequestState.OPEN, 'ws1']]);
        expect(actionCalls).toEqual([['forCommit', 'ws1', 'abc1234']]);
        await expect(client().listCommitPullRequests({ repoId: 'ws1', sha: '' })).rejects.toMatchObject({ code: Code.InvalidArgument });
        actions.forCommit = async () => { throw new PullRequestRouteError(501, 'Finding pull requests by commit is not supported for this repository'); };
        await expect(client().listCommitPullRequests({ repoId: 'ws1', sha: 'abc1234' })).rejects.toMatchObject({ code: Code.Unimplemented });
        actions.forCommit = async () => { throw new PullRequestRouteError(502, 'GitHub is down'); };
        await expect(client().listCommitPullRequests({ repoId: 'ws1', sha: 'abc1234' })).rejects.toMatchObject({ code: Code.Unavailable });
    });

    it('merges, answering FailedPrecondition when the provider refuses', async () => {
        answers.merge = { merged: true, mergeCommitSha: 'abc' };
        expect(await client().mergePullRequest({ repoId: 'ws1', number: 3, mergeMethod: 'squash', deleteSourceBranch: true }))
            .toMatchObject({ state: PullRequestState.MERGED, mergeCommitSha: 'abc' });
        expect(actionCalls).toEqual([['merge', 'ws1', '3', { mergeMethod: 'squash', deleteSourceBranch: true }]]);
        answers.merge = { merged: false };
        expect((await client().mergePullRequest({ repoId: 'ws1', number: 3 })).state).toBe(PullRequestState.OPEN);
        actions.merge = async () => { throw new PullRequestRouteError(409, 'Pull request 3 has merge conflicts'); };
        await expect(client().mergePullRequest({ repoId: 'ws1', number: 3 })).rejects.toMatchObject({ code: Code.FailedPrecondition });
    });
    it('says whether the server account wrote the pull request', async () => {
        answers.get = pr(3);
        answers.viewerIsAuthor = true;
        expect((await client().getPullRequest({ repoId: 'ws1', number: 3 })).pullRequest?.viewerIsAuthor).toBe(true);
        answers.viewerIsAuthor = undefined;
        expect((await client().getPullRequest({ repoId: 'ws1', number: 3 })).pullRequest?.viewerIsAuthor).toBe(false);
        expect(actionCalls).toContainEqual(['viewerIsAuthor', 'ws1', '3']);
    });
});
