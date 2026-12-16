import { describe, it, expect, vi } from 'vitest';
import { GitHubPullRequestsAdapter, tailLogLines } from '../../src/github/github-pull-requests-adapter';
import type { GitHubRestApi } from '../../src/github/rest-client';
import { PullRequestPreconditionError, type PullRequestCheck } from '../../src/providers/types';

const comment = (id: number, extra: Record<string, unknown> = {}) => ({
    id, user: { id: 1, login: 'alice' }, body: `c${id}`, created_at: '2024-01-01T00:00:00Z', updated_at: '2024-01-01T00:00:00Z',
    html_url: `https://github.com/o/r/pull/7#discussion_r${id}`, path: 'src/a.ts', line: 3, side: 'RIGHT', ...extra,
});

function make(overrides: Partial<Record<string, unknown>> = {}) {
    const octokit = {
        pulls: {
            get: vi.fn().mockResolvedValue({ data: { head: { sha: 'headsha', ref: 'feat', repo: { full_name: 'o/r' } } } }),
            listReviewComments: vi.fn().mockResolvedValue({ data: [] }),
            listReviews: vi.fn().mockResolvedValue({ data: [] }),
        },
        issues: { createComment: vi.fn(), listComments: vi.fn().mockResolvedValue({ data: [] }) },
        request: vi.fn(),
        graphql: vi.fn(),
        users: { getAuthenticated: vi.fn().mockResolvedValue({ data: { id: 42, login: 'yiheng' } }) },
        ...overrides,
    } as unknown as GitHubRestApi;
    return { octokit, adapter: new GitHubPullRequestsAdapter(octokit, { owner: 'o', repo: 'r' }) };
}

const check = (id: string): PullRequestCheck => ({ id, name: 'Linux tests', status: 'failure', source: 'check', detailsUrl: 'https://x/job' });

describe('GitHub review writes', () => {
    it('submits one review with line comments', async () => {
        const { octokit, adapter } = make();
        vi.mocked(octokit.request).mockResolvedValue({ data: { id: 55, html_url: 'https://r/55' } } as never);
        const review = await adapter.submitReview('r', 7, {
            event: 'request-changes', body: 'Please fix',
            comments: [
                { filePath: '/src/a.ts', endLine: 4, body: 'one' },
                { filePath: 'src/b.ts', startLine: 2, endLine: 5, side: 'left', body: 'range' },
            ],
        });
        expect(review).toEqual({ id: '55', url: 'https://r/55' });
        expect(octokit.request).toHaveBeenCalledWith('POST /repos/{owner}/{repo}/pulls/{pull_number}/reviews', {
            owner: 'o', repo: 'r', pull_number: 7, event: 'REQUEST_CHANGES', body: 'Please fix',
            comments: [
                { path: 'src/a.ts', line: 4, side: 'RIGHT', body: 'one' },
                { path: 'src/b.ts', line: 5, side: 'LEFT', start_line: 2, start_side: 'LEFT', body: 'range' },
            ],
        });
    });

    it('approves without a body or comments', async () => {
        const { octokit, adapter } = make();
        vi.mocked(octokit.request).mockResolvedValue({ data: { id: 1 } } as never);
        await adapter.submitReview('r', 7, { event: 'approve' });
        expect(vi.mocked(octokit.request).mock.calls[0][1]).toEqual({ owner: 'o', repo: 'r', pull_number: 7, event: 'APPROVE' });
    });

    it('refuses to request changes without a body', async () => {
        const { octokit, adapter } = make();
        await expect(adapter.submitReview('r', 7, { event: 'request-changes', body: '  ' })).rejects.toBeInstanceOf(PullRequestPreconditionError);
        expect(octokit.request).not.toHaveBeenCalled();
    });

    it('refuses the ADO-only votes', async () => {
        const { octokit, adapter } = make();
        await expect(adapter.submitReview('r', 7, { event: 'approve-with-suggestions' })).rejects.toBeInstanceOf(PullRequestPreconditionError);
        expect(octokit.request).not.toHaveBeenCalled();
    });

    it('creates a line thread on the head commit, and a general one as an issue comment', async () => {
        const { octokit, adapter } = make();
        vi.mocked(octokit.request).mockResolvedValue({ data: comment(9) } as never);
        const thread = await adapter.createReviewThread('r', 7, { body: 'hi', position: { filePath: 'src/a.ts', endLine: 3 } });
        expect(vi.mocked(octokit.request).mock.calls[0][1]).toMatchObject({ commit_id: 'headsha', path: 'src/a.ts', line: 3, side: 'RIGHT', body: 'hi' });
        expect(thread.id).toBe(9);
        vi.mocked(octokit.issues.createComment).mockResolvedValue({ data: comment(10, { path: null }) } as never);
        const general = await adapter.createReviewThread('r', 7, { body: 'general' });
        expect([general.id, general.kind, general.canReply]).toEqual(['comment-10', 'comment', false]);
        expect(octokit.issues.createComment).toHaveBeenCalledWith({ owner: 'o', repo: 'r', issue_number: 7, body: 'general' });
    });

    it('replies to the thread root comment', async () => {
        const { octokit, adapter } = make();
        vi.mocked(octokit.request).mockResolvedValue({ data: comment(11) } as never);
        const reply = await adapter.replyToThread('r', 7, '9', 'thanks');
        expect(octokit.request).toHaveBeenCalledWith('POST /repos/{owner}/{repo}/pulls/{pull_number}/comments/{comment_id}/replies',
            { owner: 'o', repo: 'r', pull_number: 7, comment_id: 9, body: 'thanks' });
        expect(reply.id).toBe(11);
    });

    it('groups replies under their thread and reads resolved state', async () => {
        const { octokit, adapter } = make();
        vi.mocked(octokit.pulls.listReviewComments).mockResolvedValue({ data: [comment(1), comment(2, { in_reply_to_id: 1 }), comment(3)] } as never);
        vi.mocked(octokit.graphql).mockResolvedValue({ repository: { pullRequest: { reviewThreads: {
            pageInfo: { hasNextPage: false }, nodes: [{ id: 'T1', isResolved: true, comments: { nodes: [{ databaseId: 1 }] } }],
        } } } } as never);
        const threads = await adapter.getThreads('r', 7);
        expect(threads.map(t => [t.id, t.status, t.comments.length])).toEqual([[1, 'resolved', 2], [3, 'active', 1]]);
        expect(threads.every(t => t.kind === 'discussion' && t.canReply && t.canResolve)).toBe(true);
    });

    it('lists review bodies and conversation comments as threads that take no replies, oldest first', async () => {
        const { octokit, adapter } = make();
        vi.mocked(octokit.pulls.listReviewComments).mockResolvedValue({ data: [comment(1, { created_at: '2024-01-02T00:00:00Z' })] } as never);
        vi.mocked(octokit.pulls.listReviews).mockResolvedValue({ data: [
            { id: 70, user: { id: 2, login: 'bob' }, state: 'CHANGES_REQUESTED', body: 'Please split this', submitted_at: '2024-01-03T00:00:00Z', html_url: 'https://r/70' },
            { id: 71, user: { id: 2, login: 'bob' }, state: 'APPROVED', body: '', submitted_at: '2024-01-04T00:00:00Z', html_url: 'https://r/71' },
        ] } as never);
        vi.mocked(octokit.issues.listComments).mockResolvedValue({ data: [comment(80, { path: null, created_at: '2024-01-01T00:00:00Z', body: 'General note' })] } as never);
        const threads = await adapter.getThreads('r', 7);
        expect(threads.map(t => [t.id, t.kind, t.canReply, t.canResolve, t.comments[0].body])).toEqual([
            ['comment-80', 'comment', false, false, 'General note'],
            [1, 'discussion', true, true, 'c1'],
            ['review-70', 'review-summary', false, false, 'Please split this'],
        ]);
        expect(threads[0].threadContext).toBeUndefined();
        await expect(adapter.replyToThread('r', 7, 'review-70', 'x')).rejects.toBeInstanceOf(PullRequestPreconditionError);
        await expect(adapter.setThreadResolved('r', 7, 'comment-80', true)).rejects.toBeInstanceOf(PullRequestPreconditionError);
        expect(octokit.request).not.toHaveBeenCalled();
    });

    it('resolves and reopens a thread by its root comment id', async () => {
        const { octokit, adapter } = make();
        vi.mocked(octokit.graphql).mockResolvedValueOnce({ repository: { pullRequest: { reviewThreads: {
            pageInfo: { hasNextPage: false }, nodes: [{ id: 'T1', isResolved: false, comments: { nodes: [{ databaseId: 1 }] } }],
        } } } } as never).mockResolvedValueOnce({} as never);
        await adapter.setThreadResolved('r', 7, '1', true);
        expect(vi.mocked(octokit.graphql).mock.calls[1][0]).toContain('resolveReviewThread');
        expect(vi.mocked(octokit.graphql).mock.calls[1][1]).toEqual({ id: 'T1' });
        vi.mocked(octokit.graphql).mockResolvedValueOnce({ repository: { pullRequest: { reviewThreads: { nodes: [] } } } } as never);
        await expect(adapter.setThreadResolved('r', 7, '99', true)).rejects.toMatchObject({ status: 404 });
    });

    it('reads the tail of an Actions job log without timestamps', async () => {
        const { octokit, adapter } = make();
        vi.mocked(octokit.request).mockResolvedValue({ data: '2026-12-15T02:01:33.1234567Z a\n2026-12-15T02:01:34.0000000Z b\nc\n' } as never);
        const log = await adapter.getCheckLog('r', 7, check('check-123'), 2);
        expect(octokit.request).toHaveBeenCalledWith('GET /repos/{owner}/{repo}/actions/jobs/{job_id}/logs', { owner: 'o', repo: 'r', job_id: 123 });
        expect(log).toEqual({ lines: ['b', 'c'], totalLines: 3, step: 'Linux tests', url: 'https://x/job' });
    });

    it('refuses logs for commit statuses and non-Actions check runs', async () => {
        const { octokit, adapter } = make();
        await expect(adapter.getCheckLog('r', 7, check('status-5'), 10)).rejects.toBeInstanceOf(PullRequestPreconditionError);
        vi.mocked(octokit.request).mockRejectedValue(Object.assign(new Error('Not Found'), { status: 404 }));
        await expect(adapter.getCheckLog('r', 7, check('check-5'), 10)).rejects.toBeInstanceOf(PullRequestPreconditionError);
    });

    it('merges, deleting the branch when asked', async () => {
        const { octokit, adapter } = make();
        vi.mocked(octokit.request).mockResolvedValueOnce({ data: { merged: true, sha: 'm1' } } as never).mockResolvedValueOnce({ data: '' } as never);
        const result = await adapter.mergePullRequest('r', 7, { mergeMethod: 'squash', expectedHeadSha: 'headsha', deleteSourceBranch: true });
        expect(result).toEqual({ merged: true, mergeCommitSha: 'm1' });
        expect(vi.mocked(octokit.request).mock.calls[0]).toEqual(['PUT /repos/{owner}/{repo}/pulls/{pull_number}/merge',
            { owner: 'o', repo: 'r', pull_number: 7, merge_method: 'squash', sha: 'headsha' }]);
        expect(vi.mocked(octokit.request).mock.calls[1]).toEqual(['DELETE /repos/{owner}/{repo}/git/refs/{ref}', { owner: 'o', repo: 'r', ref: 'heads/feat' }]);
    });

    it('turns 405 and 409 merge answers into precondition errors', async () => {
        const { octokit, adapter } = make();
        vi.mocked(octokit.request).mockRejectedValue(Object.assign(new Error('Pull Request is not mergeable'), { status: 405 }));
        await expect(adapter.mergePullRequest('r', 7, {})).rejects.toThrow(PullRequestPreconditionError);
        vi.mocked(octokit.request).mockRejectedValue(Object.assign(new Error('boom'), { status: 500 }));
        await expect(adapter.mergePullRequest('r', 7, {})).rejects.not.toBeInstanceOf(PullRequestPreconditionError);
    });

    it('tailLogLines handles empty and CRLF logs', () => {
        expect(tailLogLines('', 5)).toEqual({ lines: [], totalLines: 0 });
        expect(tailLogLines('a\r\nb\r\n', 5)).toEqual({ lines: ['a', 'b'], totalLines: 2 });
    });
    it('reads the signed-in account once', async () => {
        const { octokit, adapter } = make();
        expect(await adapter.getViewer()).toEqual({ id: '42', login: 'yiheng' });
        await adapter.getViewer();
        expect(octokit.users.getAuthenticated).toHaveBeenCalledTimes(1);
    });
});
