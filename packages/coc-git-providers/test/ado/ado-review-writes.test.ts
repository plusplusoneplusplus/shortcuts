import { describe, it, expect, vi, beforeEach } from 'vitest';
import { AdoPullRequestsAdapter, adoBuildIdFromUrl, pickAdoFailedLogRecord } from '../../src/ado/ado-pull-requests-adapter';
import type { AdoPullRequestsService } from '../../src/ado/pull-requests-service';
import { AdoPullRequestError } from '../../src/ado/pull-requests-service';
import { PullRequestPreconditionError, type PullRequestCheck } from '../../src/providers/types';
import { setLogger, nullLogger } from '@plusplusoneplusplus/coc-core/logger';

const activePr = {
    pullRequestId: 42,
    title: 'Fix bug',
    status: 1,
    isDraft: false,
    mergeStatus: 3,
    lastMergeSourceCommit: { commitId: 'head1' },
    lastMergeTargetCommit: { commitId: 'base1' },
};

function makeService() {
    return {
        createThread: vi.fn().mockImplementation(async (_r: string, _p: number, t: { comments: { content: string }[] }) => ({
            id: 7, status: 1, comments: [{ id: 1, content: t.comments[0].content, author: { id: 'me', displayName: 'Me' } }],
            threadContext: (t as { threadContext?: unknown }).threadContext,
        })),
        createComment: vi.fn().mockResolvedValue({ id: 2, content: 'reply', author: { id: 'me', displayName: 'Me' }, publishedDate: '2026-12-15T00:00:00Z' }),
        updateThread: vi.fn().mockResolvedValue({ id: 7, status: 2 }),
        setReviewerVote: vi.fn().mockResolvedValue({ id: 'me', vote: 10 }),
        getPullRequestById: vi.fn().mockResolvedValue({ ...activePr }),
        updatePullRequest: vi.fn().mockResolvedValue({ ...activePr, status: 3, lastMergeCommit: { commitId: 'merged1' } }),
        getBuildTimeline: vi.fn(),
        getBuildLogLines: vi.fn(),
    };
}

type Svc = ReturnType<typeof makeService>;
const adapter = (svc: Svc, userId: string | (() => Promise<undefined>) = 'me') =>
    new AdoPullRequestsAdapter(svc as unknown as AdoPullRequestsService, 'proj', 'repo', userId);

beforeEach(() => setLogger(nullLogger));

describe('AdoPullRequestsAdapter review writes', () => {
    it('getThreads marks ADO system threads (votes, policy notes) as taking no replies', async () => {
        const svc = { ...makeService(), getThreads: vi.fn().mockResolvedValue([
            { id: 1, status: 1, comments: [{ id: 1, content: 'Please rename', commentType: 1 }] },
            { id: 2, status: 1, comments: [{ id: 1, content: 'Me voted 10', commentType: 3 }] },
        ]) };
        const threads = await adapter(svc as unknown as Svc).getThreads('repo', 42);
        expect(threads.map(t => [t.id, t.kind, t.canReply, t.canResolve])).toEqual([[1, 'discussion', true, true], [2, 'system', false, false]]);
    });

    it('submitReview posts line comments, the body and the approve vote', async () => {
        const svc = makeService();
        const result = await adapter(svc).submitReview('repo', 42, {
            event: 'approve',
            body: 'Looks good',
            comments: [
                { filePath: 'src/a.ts', endLine: 5, body: 'nit' },
                { filePath: '/src/b.ts', startLine: 2, endLine: 4, side: 'left', body: 'old side' },
            ],
        });
        expect(result).toEqual({ id: '' });
        expect(svc.createThread).toHaveBeenCalledTimes(3);
        expect(svc.createThread.mock.calls[0][2]).toMatchObject({
            comments: [{ content: 'nit', commentType: 1 }],
            threadContext: { filePath: '/src/a.ts', rightFileStart: { line: 5, offset: 1 }, rightFileEnd: { line: 5, offset: 1 } },
        });
        expect(svc.createThread.mock.calls[1][2]).toMatchObject({
            threadContext: { filePath: '/src/b.ts', leftFileStart: { line: 2, offset: 1 }, leftFileEnd: { line: 4, offset: 1 } },
        });
        expect(svc.createThread.mock.calls[2][2]).not.toHaveProperty('threadContext');
        expect(svc.setReviewerVote).toHaveBeenCalledWith('repo', 42, 'me', 10, 'proj');
    });

    it('request-changes votes waiting-for-author and comment does not vote', async () => {
        const svc = makeService();
        await adapter(svc).submitReview('repo', 42, { event: 'request-changes', body: 'fix it' });
        expect(svc.setReviewerVote).toHaveBeenCalledWith('repo', 42, 'me', -5, 'proj');
        svc.setReviewerVote.mockClear();
        await adapter(svc).submitReview('repo', 42, { event: 'comment', body: 'fyi' });
        expect(svc.setReviewerVote).not.toHaveBeenCalled();
    });

    it('request-changes without a body only casts the wait-for-author vote', async () => {
        const svc = makeService();
        await adapter(svc).submitReview('repo', 42, { event: 'request-changes', body: '' });
        expect(svc.setReviewerVote).toHaveBeenCalledWith('repo', 42, 'me', -5, 'proj');
        expect(svc.createThread).not.toHaveBeenCalled();
    });

    it('submitReview fails before posting when the voter is unknown', async () => {
        const svc = makeService();
        await expect(adapter(svc, async () => undefined).submitReview('repo', 42, { event: 'approve', comments: [{ filePath: 'a', endLine: 1, body: 'x' }] }))
            .rejects.toThrow(/signed-in/);
        expect(svc.createThread).not.toHaveBeenCalled();
    });

    it('createReviewThread maps the created thread', async () => {
        const svc = makeService();
        const thread = await adapter(svc).createReviewThread('repo', 42, { body: 'hi', position: { filePath: 'x.ts', endLine: 3 } });
        expect(thread.id).toBe(7);
        expect(thread.threadContext).toMatchObject({ filePath: '/x.ts', startLine: 3, endLine: 3, side: 'right' });
        expect(thread.comments[0].body).toBe('hi');
    });

    it('replyToThread posts a child of the first comment', async () => {
        const svc = makeService();
        const comment = await adapter(svc).replyToThread('repo', 42, '7', 'reply');
        expect(svc.createComment).toHaveBeenCalledWith('repo', 42, 7, { content: 'reply', parentCommentId: 1, commentType: 1 }, 'proj');
        expect(comment).toMatchObject({ id: 2, body: 'reply' });
        expect(comment.createdAt.toISOString()).toBe('2026-12-15T00:00:00.000Z');
    });

    it('setThreadResolved sets fixed or active', async () => {
        const svc = makeService();
        await adapter(svc).setThreadResolved('repo', 42, '7', true);
        expect(svc.updateThread).toHaveBeenLastCalledWith('repo', 42, 7, { status: 2 }, 'proj');
        await adapter(svc).setThreadResolved('repo', 42, '7', false);
        expect(svc.updateThread).toHaveBeenLastCalledWith('repo', 42, 7, { status: 1 }, 'proj');
    });

    it('setThreadStatus sends every ADO thread state, and getThreads reads them back', async () => {
        const svc = makeService();
        const states = ['active', 'resolved', 'wont-fix', 'closed', 'by-design', 'pending'] as const;
        for (const s of states) {await adapter(svc).setThreadStatus('repo', 42, '7', s);}
        expect(svc.updateThread.mock.calls.map(c => (c[3] as { status: number }).status)).toEqual([1, 2, 3, 4, 5, 6]);
        const read = { ...makeService(), getThreads: vi.fn().mockResolvedValue([1, 2, 3, 4, 5, 6].map(status => ({ id: status, status, comments: [] }))) };
        expect((await adapter(read as unknown as Svc).getThreads('repo', 42)).map(t => t.status)).toEqual([...states]);
    });

    it('casts the extra ADO votes', async () => {
        const svc = makeService();
        for (const event of ['approve-with-suggestions', 'reject', 'reset-vote'] as const) {
            await adapter(svc).submitReview('repo', 42, { event });
        }
        expect(svc.setReviewerVote.mock.calls.map(c => c[3])).toEqual([5, -10, 0]);
    });

    it('setReviewerRequired keeps the reviewer vote and flips isRequired', async () => {
        const svc = { ...makeService(),
            getReviewers: vi.fn().mockResolvedValue([{ id: 'u1', displayName: 'Ann', vote: 5, isRequired: false }]),
            setReviewerRequired: vi.fn().mockResolvedValue({ id: 'u1', displayName: 'Ann', vote: 5, isRequired: true }),
        };
        const reviewer = await adapter(svc as unknown as Svc).setReviewerRequired('repo', 42, 'u1', true);
        expect(svc.setReviewerRequired).toHaveBeenCalledWith('repo', 42, 'u1', true, 5, 'proj');
        expect([reviewer.identity.displayName, reviewer.isRequired]).toEqual(['Ann', true]);
        await expect(adapter(svc as unknown as Svc).setReviewerRequired('repo', 42, 'nobody', true)).rejects.toMatchObject({ status: 404 });
    });
});

describe('AdoPullRequestsAdapter.getCheckLog', () => {
    const check = (detailsUrl?: string, raw?: unknown): PullRequestCheck => ({ id: 'check-1', name: 'CI', status: 'failure', source: 'check', detailsUrl, raw });

    it('reads the last failed task log and strips timestamps', async () => {
        const svc = makeService();
        svc.getBuildTimeline.mockResolvedValue({
            records: [
                { name: 'Checkout', type: 'Task', result: 'succeeded', log: { id: 3 }, finishTime: '2026-12-15T00:00:01Z' },
                { name: 'Build', type: 'Task', result: 'failed', log: { id: 5 }, finishTime: '2026-12-15T00:00:05Z' },
                { name: 'Job', type: 'Job', result: 'failed', log: { id: 9 }, finishTime: '2026-12-15T00:00:09Z' },
            ],
        });
        svc.getBuildLogLines.mockResolvedValue([
            '2026-12-15T02:01:33.1234567Z line 1',
            '2026-12-15T02:01:34.0000000Z line 2',
            'line 3',
        ]);
        const log = await adapter(svc).getCheckLog('repo', 42, check('https://dev.azure.com/o/p/_build/results?buildId=77&view=logs'), 2);
        expect(svc.getBuildTimeline).toHaveBeenCalledWith(77, 'proj');
        expect(svc.getBuildLogLines).toHaveBeenCalledWith(77, 5, 'proj');
        expect(log).toEqual({ lines: ['line 2', 'line 3'], totalLines: 3, step: 'Build', url: 'https://dev.azure.com/o/p/_build/results?buildId=77&view=logs' });
    });

    it('falls back to the raw status targetUrl', async () => {
        const svc = makeService();
        svc.getBuildTimeline.mockResolvedValue({ records: [{ name: 'Only', type: 'Task', result: 'succeeded', log: { id: 1 } }] });
        svc.getBuildLogLines.mockResolvedValue(['a']);
        const log = await adapter(svc).getCheckLog('repo', 42, check(undefined, { targetUrl: 'https://x/_build/results?buildId=5' }), 10);
        expect(log.step).toBe('Only');
        expect(log.lines).toEqual(['a']);
    });

    it('rejects checks without a build', async () => {
        const svc = makeService();
        await expect(adapter(svc).getCheckLog('repo', 42, check('https://example.com/status'), 10)).rejects.toBeInstanceOf(PullRequestPreconditionError);
    });

    it('rejects builds without logs', async () => {
        const svc = makeService();
        svc.getBuildTimeline.mockResolvedValue({ records: [{ name: 'Queued', type: 'Job' }] });
        await expect(adapter(svc).getCheckLog('repo', 42, check('https://x?buildId=1'), 10)).rejects.toBeInstanceOf(PullRequestPreconditionError);
    });

    it('helpers', () => {
        expect(adoBuildIdFromUrl('https://dev.azure.com/o/p/_build/results?buildId=12')).toBe(12);
        expect(adoBuildIdFromUrl('https://x/_apis/build/builds/34')).toBe(34);
        expect(adoBuildIdFromUrl(undefined)).toBeUndefined();
        expect(pickAdoFailedLogRecord([{ name: 'a', log: { id: 1 }, result: 2, type: 'Task' }])?.name).toBe('a');
    });
});

describe('AdoPullRequestsAdapter.mergePullRequest', () => {
    it('completes with the head commit and options', async () => {
        const svc = makeService();
        const result = await adapter(svc).mergePullRequest('repo', 42, {
            mergeMethod: 'squash', deleteSourceBranch: true, commitTitle: 'Title', commitMessage: 'Body', expectedHeadSha: 'head1',
        });
        expect(svc.updatePullRequest).toHaveBeenCalledWith('repo', 42, {
            status: 3,
            lastMergeSourceCommit: { commitId: 'head1' },
            completionOptions: { mergeStrategy: 2, deleteSourceBranch: true, mergeCommitMessage: 'Title\n\nBody' },
        }, 'proj');
        expect(result).toEqual({ merged: true, mergeCommitSha: 'merged1' });
    });

    it('reports merged false when ADO finishes later', async () => {
        const svc = makeService();
        svc.updatePullRequest.mockResolvedValue({ ...activePr, status: 1 });
        expect(await adapter(svc).mergePullRequest('repo', 42, {})).toEqual({ merged: false });
    });

    it.each([
        [{ status: 3 }, /not active/],
        [{ isDraft: true }, /draft/],
        [{ mergeStatus: 2 }, /conflicts/],
        [{ mergeStatus: 4 }, /policy/],
    ])('refuses %o', async (patch, message) => {
        const svc = makeService();
        svc.getPullRequestById.mockResolvedValue({ ...activePr, ...patch });
        await expect(adapter(svc).mergePullRequest('repo', 42, {})).rejects.toThrow(message);
        expect(svc.updatePullRequest).not.toHaveBeenCalled();
    });

    it('refuses when the head moved', async () => {
        const svc = makeService();
        await expect(adapter(svc).mergePullRequest('repo', 42, { expectedHeadSha: 'other' })).rejects.toBeInstanceOf(PullRequestPreconditionError);
    });

    it('maps provider 400/409 to a precondition error with its message', async () => {
        const svc = makeService();
        const cause = Object.assign(new Error('raw'), { statusCode: 400, result: { message: 'TF401181: policies not met' } });
        svc.updatePullRequest.mockRejectedValue(new AdoPullRequestError('Failed to update pull request 42', cause));
        const err = await adapter(svc).mergePullRequest('repo', 42, {}).catch(e => e);
        expect(err).toBeInstanceOf(PullRequestPreconditionError);
        expect(err.message).toBe('TF401181: policies not met');
    });

    it('passes other provider errors through', async () => {
        const svc = makeService();
        const cause = Object.assign(new Error('boom'), { statusCode: 500 });
        svc.updatePullRequest.mockRejectedValue(new AdoPullRequestError('Failed', cause));
        await expect(adapter(svc).mergePullRequest('repo', 42, {})).rejects.toBeInstanceOf(AdoPullRequestError);
    });
});
