import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { AdoPullRequestsAdapter, mapAdoAutoMerge, mapAdoPolicyCheck } from '../../src/ado/ado-pull-requests-adapter';
import type { AdoPullRequestsService } from '../../src/ado/pull-requests-service';
import { VersionControlChangeType } from '../../src/ado/pull-requests-service';
import {
    GitPullRequestMergeStrategy,
    PullRequestAsyncStatus,
} from 'azure-devops-node-api/interfaces/GitInterfaces';
import type { GitPullRequest } from 'azure-devops-node-api/interfaces/GitInterfaces';
import type { PullRequest, CommentThread, Reviewer } from '../../src/providers/types';
import { setLogger, nullLogger } from '@plusplusoneplusplus/coc-core/logger';
import type { Logger } from '@plusplusoneplusplus/coc-core/logger';

// ── fixtures ─────────────────────────────────────────────────

const mockAdoPr = {
    pullRequestId: 42,
    title: 'Fix bug',
    description: 'Fixes a nasty bug',
    createdBy: { id: 'user-1', displayName: 'Alice', uniqueName: 'alice@example.com', imageUrl: 'https://avatar.example.com/alice' },
    sourceRefName: 'refs/heads/feature/fix',
    targetRefName: 'refs/heads/main',
    status: 1, // Active
    isDraft: false,
    creationDate: new Date('2024-01-01T00:00:00Z'),
    closedDate: new Date('2024-01-05T00:00:00Z'),
    url: 'https://dev.azure.com/org/proj/_git/repo/pullrequest/42',
    reviewers: [
        { id: 'user-2', displayName: 'Bob', uniqueName: 'bob@example.com', vote: 10, isRequired: true },
    ],
    labels: [{ name: 'bug' }],
    lastMergeSourceCommit: { commitId: 'aabbcc1122' },
    lastMergeTargetCommit: { commitId: 'ddeeff3344' },
};

const mockAdoThread = {
    id: 1,
    comments: [
        {
            id: 10,
            author: { id: 'user-1', displayName: 'Alice', uniqueName: 'alice@example.com' },
            content: 'LGTM',
            publishedDate: new Date('2024-01-02T00:00:00Z'),
            lastUpdatedDate: new Date('2024-01-03T00:00:00Z'),
            _links: { self: { href: 'https://comment.url' } },
        },
    ],
    status: 1, // active
    publishedDate: new Date('2024-01-02T00:00:00Z'),
    threadContext: {
        filePath: '/src/foo.ts',
        rightFileStart: { line: 8, offset: 1 },
        rightFileEnd: { line: 9, offset: 4 },
    },
};

const mockAdoReviewer = {
    id: 'user-2',
    displayName: 'Bob',
    uniqueName: 'bob@example.com',
    vote: 10,
    isRequired: true,
};

const mockAdoCommit = {
    commitId: 'abc1234deadbeef0000000000000000000000000',
    comment: 'feat: stream JSONL parser\n\nMore details.',
    author: {
        name: 'Alice',
        email: 'alice@example.com',
        date: new Date('2024-01-04T12:34:56Z'),
    },
    committer: {
        name: 'Alice',
        email: 'alice@example.com',
        date: new Date('2024-01-04T12:34:56Z'),
    },
    remoteUrl: 'https://dev.azure.com/org/proj/_git/repo/commit/abc1234',
};

function makeMockService(overrides: Partial<Record<string, ReturnType<typeof vi.fn>>> = {}): AdoPullRequestsService {
    return {
        listPullRequests: vi.fn().mockResolvedValue([mockAdoPr]),
        getPullRequestById: vi.fn().mockResolvedValue(mockAdoPr),
        createPullRequest: vi.fn().mockResolvedValue(mockAdoPr),
        updatePullRequest: vi.fn().mockResolvedValue(mockAdoPr),
        getThreads: vi.fn().mockResolvedValue([mockAdoThread]),
        createThread: vi.fn().mockResolvedValue(mockAdoThread),
        getReviewers: vi.fn().mockResolvedValue([mockAdoReviewer]),
        addReviewers: vi.fn().mockResolvedValue([mockAdoReviewer]),
        getPullRequestCommits: vi.fn().mockResolvedValue([mockAdoCommit]),
        getPullRequestIterations: vi.fn().mockResolvedValue([]),
        getPullRequestIterationChanges: vi.fn().mockResolvedValue({ changeEntries: [] }),
        getFileContent: vi.fn().mockResolvedValue(''),
        getPullRequestStatuses: vi.fn().mockResolvedValue([]),
        getCommitStatuses: vi.fn().mockResolvedValue([]),
        ...overrides,
    } as unknown as AdoPullRequestsService;
}

// ── tests ─────────────────────────────────────────────────────

describe('AdoPullRequestsAdapter', () => {
    it.each([
        [PullRequestAsyncStatus.Conflicts, 'conflicting'],
        [PullRequestAsyncStatus.Queued, 'unknown'],
        [PullRequestAsyncStatus.NotSet, 'unknown'],
        [PullRequestAsyncStatus.RejectedByPolicy, 'blocked'],
        [PullRequestAsyncStatus.Failure, 'blocked'],
        [PullRequestAsyncStatus.Succeeded, 'mergeable'],
    ] as const)('maps authoritative merge preview %s independently of auto-complete', async (mergeStatus, state) => {
        const service = makeMockService({ getPullRequestById: vi.fn().mockResolvedValue({ ...mockAdoPr, mergeStatus }) });
        expect((await new AdoPullRequestsAdapter(service, 'project').getPullRequest('repo', 42)).mergeability?.state).toBe(state);
    });

    it('excludes stale and unqualified PR statuses from current-head checks', async () => {
        const service = makeMockService({
            getPullRequestIterations: vi.fn().mockResolvedValue([{ id: 2, sourceRefCommit: { commitId: 'new-head' } }]),
            getPullRequestStatuses: vi.fn().mockResolvedValue([
                { id: 1, state: 2, iterationId: 1, context: { name: 'stale' } },
                { id: 2, state: 2, context: { name: 'unqualified' } },
                { id: 3, state: 1, iterationId: 2, context: { name: 'current' } },
            ]),
        });

        const adapter = new AdoPullRequestsAdapter(service, 'project');
        const checks = await adapter.getChecks('repo', 42, 'new-head');
        expect(checks.map(c => c.name)).toEqual(['current']);
        expect(service.getCommitStatuses).toHaveBeenCalledWith('repo', 'new-head', 'project', true, undefined);
        await expect(adapter.getChecks('repo', 42, 'old-head')).rejects.toThrow('head changed');
        vi.mocked(service.getCommitStatuses).mockRejectedValueOnce(new Error('Permission denied'));
        await expect(adapter.getChecks('repo', 42, 'new-head')).rejects.toThrow('Permission denied');
    });

    it('detects base-only branch movement and waits for a matching provider merge preview', async () => {
        const getRefTip = vi.fn().mockResolvedValueOnce('aabbcc1122').mockResolvedValueOnce('new-base');
        const service = makeMockService({
            getPullRequestById: vi.fn().mockResolvedValue({ ...mockAdoPr, mergeStatus: PullRequestAsyncStatus.Conflicts }),
            getRefTip,
        });
        const snapshot = await new AdoPullRequestsAdapter(service, 'project').getPullRequest('repo', 42, { freshRefs: true });
        expect(snapshot).toMatchObject({ headSha: 'aabbcc1122', baseSha: 'new-base', mergeability: { state: 'unknown' } });
        expect(getRefTip).toHaveBeenNthCalledWith(2, 'repo', 'refs/heads/main', 'project');
    });
    let service: AdoPullRequestsService;
    let adapter: AdoPullRequestsAdapter;
    let mockLogger: Logger;

    beforeEach(() => {
        service = makeMockService();
        adapter = new AdoPullRequestsAdapter(service, 'my-project');
        mockLogger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
        setLogger(mockLogger);
    });

    afterEach(() => {
        setLogger(nullLogger);
    });

    // ── listPullRequests ─────────────────────────────────────

    describe('listPullRequests', () => {
        it('maps ADO PR to canonical PullRequest', async () => {
            const results = await adapter.listPullRequests('repo-id');
            expect(results).toHaveLength(1);
            const pr: PullRequest = results[0];
            expect(pr.id).toBe(42);
            expect(pr.number).toBe(42);
            expect(pr.title).toBe('Fix bug');
            expect(pr.description).toBe('Fixes a nasty bug');
            expect(pr.author.id).toBe('user-1');
            expect(pr.author.displayName).toBe('Alice');
            expect(pr.author.email).toBe('alice@example.com');
            expect(pr.sourceBranch).toBe('feature/fix');
            expect(pr.targetBranch).toBe('main');
            expect(pr.headSha).toBe('aabbcc1122');
            expect(pr.baseSha).toBe('ddeeff3344');
            expect(pr.status).toBe('open');
            expect(pr.isDraft).toBe(false);
            expect(pr.labels).toEqual(['bug']);
            expect(pr.raw).toBe(mockAdoPr);
        });

        it('maps reviewers correctly', async () => {
            const results = await adapter.listPullRequests('repo-id');
            const reviewer: Reviewer = results[0].reviewers[0];
            expect(reviewer.identity.id).toBe('user-2');
            expect(reviewer.vote).toBe('approved');
            expect(reviewer.isRequired).toBe(true);
        });

        it('passes criteria to service', async () => {
            await adapter.listPullRequests('repo-id', { sourceBranch: 'feature/fix', targetBranch: 'main', top: 5, skip: 10 });
            expect(service.listPullRequests).toHaveBeenCalledWith(
                'repo-id',
                { sourceRefName: 'refs/heads/feature/fix', targetRefName: 'refs/heads/main', status: 1 },
                'my-project',
                5,
                10,
            );
        });

        it('defaults to active status when no status is specified', async () => {
            await adapter.listPullRequests('repo-id');
            expect(service.listPullRequests).toHaveBeenCalledWith(
                'repo-id',
                { status: 1 },
                'my-project',
                undefined,
                undefined,
            );
        });

        it.each([
            ['open', 1],      // PullRequestStatus.Active
            ['merged', 3],    // PullRequestStatus.Completed
            ['closed', 2],    // PullRequestStatus.Abandoned
            ['all', 4],       // PullRequestStatus.All
        ])('maps criteria.status="%s" to ADO status %d', async (status, adoStatus) => {
            await adapter.listPullRequests('repo-id', { status });
            expect(service.listPullRequests).toHaveBeenCalledWith(
                'repo-id',
                { status: adoStatus },
                'my-project',
                undefined,
                undefined,
            );
        });

        it('defaults to active status for unrecognized status values', async () => {
            await adapter.listPullRequests('repo-id', { status: 'unknown-value' });
            expect(service.listPullRequests).toHaveBeenCalledWith(
                'repo-id',
                { status: 1 },
                'my-project',
                undefined,
                undefined,
            );
        });
    });

    // ── currentUserId / author filtering ─────────────────────

    describe('currentUserId filtering', () => {
        it('filters by currentUserId when no authorId in criteria', async () => {
            const svc = makeMockService();
            const a = new AdoPullRequestsAdapter(svc, 'my-project', undefined, 'current-user-guid');
            await a.listPullRequests('repo-id');
            expect(svc.listPullRequests).toHaveBeenCalledWith(
                'repo-id',
                { status: 1, creatorId: 'current-user-guid' },
                'my-project',
                undefined,
                undefined,
            );
        });

        it('uses explicit authorId over currentUserId', async () => {
            const svc = makeMockService();
            const a = new AdoPullRequestsAdapter(svc, 'my-project', undefined, 'current-user-guid');
            await a.listPullRequests('repo-id', { authorId: 'other-user-guid' });
            expect(svc.listPullRequests).toHaveBeenCalledWith(
                'repo-id',
                { status: 1, creatorId: 'other-user-guid' },
                'my-project',
                undefined,
                undefined,
            );
        });

        it('does not set creatorId when neither authorId nor currentUserId is provided', async () => {
            const svc = makeMockService();
            const a = new AdoPullRequestsAdapter(svc, 'my-project');
            await a.listPullRequests('repo-id');
            expect(svc.listPullRequests).toHaveBeenCalledWith(
                'repo-id',
                { status: 1 },
                'my-project',
                undefined,
                undefined,
            );
        });

        it('combines currentUserId with status and branch criteria', async () => {
            const svc = makeMockService();
            const a = new AdoPullRequestsAdapter(svc, 'my-project', undefined, 'current-user-guid');
            await a.listPullRequests('repo-id', { status: 'all', targetBranch: 'main' });
            expect(svc.listPullRequests).toHaveBeenCalledWith(
                'repo-id',
                { targetRefName: 'refs/heads/main', status: 4, creatorId: 'current-user-guid' },
                'my-project',
                undefined,
                undefined,
            );
        });

        it('scope=all skips currentUserId even when provided', async () => {
            const svc = makeMockService();
            const a = new AdoPullRequestsAdapter(svc, 'my-project', undefined, 'current-user-guid');
            await a.listPullRequests('repo-id', { scope: 'all' });
            expect(svc.listPullRequests).toHaveBeenCalledWith(
                'repo-id',
                { status: 1 },
                'my-project',
                undefined,
                undefined,
            );
        });

        it('scope=mine uses currentUserId (explicit)', async () => {
            const svc = makeMockService();
            const a = new AdoPullRequestsAdapter(svc, 'my-project', undefined, 'current-user-guid');
            await a.listPullRequests('repo-id', { scope: 'mine' });
            expect(svc.listPullRequests).toHaveBeenCalledWith(
                'repo-id',
                { status: 1, creatorId: 'current-user-guid' },
                'my-project',
                undefined,
                undefined,
            );
        });

        it('scope=all still allows explicit authorId', async () => {
            const svc = makeMockService();
            const a = new AdoPullRequestsAdapter(svc, 'my-project', undefined, 'current-user-guid');
            await a.listPullRequests('repo-id', { scope: 'all', authorId: 'specific-user' });
            expect(svc.listPullRequests).toHaveBeenCalledWith(
                'repo-id',
                { status: 1, creatorId: 'specific-user' },
                'my-project',
                undefined,
                undefined,
            );
        });
    });

    // ── getPullRequest ───────────────────────────────────────

    describe('getPullRequest', () => {
        it('returns canonical PullRequest from getPullRequestById', async () => {
            const pr = await adapter.getPullRequest('repo-id', 42);
            expect(pr.id).toBe(42);
            expect(service.getPullRequestById).toHaveBeenCalledWith(42, 'my-project');
        });
    });

    // ── createPullRequest ────────────────────────────────────

    describe('createPullRequest', () => {
        it('passes correct payload to service.createPullRequest', async () => {
            const input = {
                title: 'New PR',
                description: 'desc',
                sourceBranch: 'feature',
                targetBranch: 'main',
                reviewerIds: ['user-3'],
            };
            await adapter.createPullRequest('repo-id', input);
            expect(service.createPullRequest).toHaveBeenCalledWith(
                'repo-id',
                {
                    title: 'New PR',
                    description: 'desc',
                    sourceRefName: 'refs/heads/feature',
                    targetRefName: 'refs/heads/main',
                    reviewers: [{ id: 'user-3' }],
                },
                'my-project',
            );
        });

        it('creates a draft when isDraft is set', async () => {
            await adapter.createPullRequest('repo-id', { title: 'T', sourceBranch: 'a', targetBranch: 'b', isDraft: true });
            expect(service.createPullRequest).toHaveBeenCalledWith('repo-id', expect.objectContaining({ isDraft: true }), 'my-project');
        });
    });

    describe('getFileBytes', () => {
        it('reads the file at the commit with a rooted path', async () => {
            const svc = makeMockService({ getFileBytes: vi.fn().mockResolvedValue(Buffer.from('x')) });
            const a = new AdoPullRequestsAdapter(svc, 'p', 'r');
            expect(Buffer.from(await a.getFileBytes('ws', 'src/a.ts', 'sha1')).toString()).toBe('x');
            expect(svc.getFileBytes).toHaveBeenCalledWith('r', '/src/a.ts', 'sha1', 'p');
        });
    });

    describe('setAutoMerge', () => {
        it.each([['merge', 1], ['squash', 2], ['rebase', 3]] as const)('sets auto-complete with the %s strategy', async (mergeMethod, mergeStrategy) => {
            const svc = makeMockService();
            const a = new AdoPullRequestsAdapter(svc, 'p', undefined, async () => 'me-id');
            await a.setAutoMerge('repo', 7, true, { mergeMethod });
            expect(svc.updatePullRequest).toHaveBeenCalledWith('repo', 7, {
                autoCompleteSetBy: { id: 'me-id' },
                completionOptions: { mergeStrategy },
            }, 'p');
        });

        it('clears auto-complete when disabled', async () => {
            const svc = makeMockService();
            await new AdoPullRequestsAdapter(svc, 'p').setAutoMerge('repo', 7, false);
            expect(svc.updatePullRequest).toHaveBeenCalledWith('repo', 7, { autoCompleteSetBy: null }, 'p');
        });
    });

    // ── updatePullRequest ────────────────────────────────────

    describe('updatePullRequest', () => {
        it('passes title and description updates', async () => {
            await adapter.updatePullRequest('repo-id', 42, { title: 'Updated', description: 'New desc' });
            expect(service.updatePullRequest).toHaveBeenCalledWith(
                'repo-id',
                42,
                { title: 'Updated', description: 'New desc' },
                'my-project',
            );
        });
    });

    // ── getThreads ───────────────────────────────────────────

    describe('getThreads', () => {
        it('maps ADO threads to canonical CommentThread', async () => {
            const threads = await adapter.getThreads('repo-id', 42);
            expect(threads).toHaveLength(1);
            const thread: CommentThread = threads[0];
            expect(thread.id).toBe(1);
            expect(thread.status).toBe('active');
            expect(thread.comments).toHaveLength(1);
            const comment = thread.comments[0];
            expect(comment.id).toBe(10);
            expect(comment.body).toBe('LGTM');
            expect(comment.author.email).toBe('alice@example.com');
            expect(thread.threadContext).toEqual({
                filePath: '/src/foo.ts',
                line: 9,
                startLine: 8,
                endLine: 9,
                side: 'right',
            });
        });
    });

    // ── createThread ─────────────────────────────────────────

    describe('createThread', () => {
        it('creates thread with comment body', async () => {
            const thread = await adapter.createThread('repo-id', 42, 'Hello');
            expect(service.createThread).toHaveBeenCalledWith(
                'repo-id',
                42,
                { comments: [{ content: 'Hello', commentType: 1 }] },
                'my-project',
            );
            expect(thread.id).toBe(1);
        });
    });

    // ── getReviewers ─────────────────────────────────────────

    describe('getReviewers', () => {
        it('maps ADO reviewers to canonical Reviewer', async () => {
            const reviewers = await adapter.getReviewers('repo-id', 42);
            expect(reviewers).toHaveLength(1);
            expect(reviewers[0].identity.id).toBe('user-2');
            expect(reviewers[0].vote).toBe('approved');
        });

        it('answers from the PR read it shares with getPullRequest (one request)', async () => {
            const svc = makeMockService();
            const a = new AdoPullRequestsAdapter(svc, 'my-project');
            await Promise.all([a.getPullRequest('repo-id', 42), a.getReviewers('repo-id', 42)]);
            expect(svc.getPullRequestById).toHaveBeenCalledOnce();
            expect(svc.getReviewers).not.toHaveBeenCalled();
        });

        it('falls back to the reviewers endpoint when the PR payload has no reviewers', async () => {
            const svc = makeMockService({
                getPullRequestById: vi.fn().mockResolvedValue({ ...mockAdoPr, reviewers: undefined }),
            });
            const a = new AdoPullRequestsAdapter(svc, 'my-project');
            expect(await a.getReviewers('repo-id', 42)).toHaveLength(1);
            expect(svc.getReviewers).toHaveBeenCalledWith('repo-id', 42, 'my-project');
        });

        it('re-reads the PR after a write to it', async () => {
            const svc = makeMockService();
            const a = new AdoPullRequestsAdapter(svc, 'my-project');
            await a.getPullRequest('repo-id', 42);
            await a.updatePullRequest('repo-id', 42, { title: 'T' });
            await a.getReviewers('repo-id', 42);
            expect(svc.getPullRequestById).toHaveBeenCalledTimes(2);
        });
    });

    describe('lazy current user id', () => {
        it('resolves the user id only when a call needs it, once', async () => {
            const svc = makeMockService();
            const resolveUserId = vi.fn().mockResolvedValue('me-id');
            const a = new AdoPullRequestsAdapter(svc, 'my-project', undefined, resolveUserId);
            await a.getPullRequest('repo-id', 42);
            await a.getChecks('repo-id', 42);
            expect(resolveUserId).not.toHaveBeenCalled();
            await a.listPullRequests('repo-id');
            await a.listPullRequests('repo-id', { scope: 'mine' });
            expect(resolveUserId).toHaveBeenCalledOnce();
            expect(svc.listPullRequests).toHaveBeenLastCalledWith('repo-id', expect.objectContaining({ creatorId: 'me-id' }), 'my-project', undefined, undefined);
        });

        it('retries a lookup that found no user', async () => {
            const svc = makeMockService();
            const resolveUserId = vi.fn().mockResolvedValueOnce(null).mockResolvedValueOnce('me-id');
            const a = new AdoPullRequestsAdapter(svc, 'my-project', undefined, resolveUserId);
            await a.listPullRequests('repo-id');
            await a.listPullRequests('repo-id');
            expect(resolveUserId).toHaveBeenCalledTimes(2);
            expect(svc.listPullRequests).toHaveBeenLastCalledWith('repo-id', expect.objectContaining({ creatorId: 'me-id' }), 'my-project', undefined, undefined);
        });
    });

    // ── addReviewers ─────────────────────────────────────────

    describe('addReviewers', () => {
        it('maps reviewer IDs to objects and returns canonical Reviewer', async () => {
            await adapter.addReviewers('repo-id', 42, ['user-3', 'user-4']);
            expect(service.addReviewers).toHaveBeenCalledWith(
                'repo-id',
                42,
                [{ id: 'user-3' }, { id: 'user-4' }],
                'my-project',
            );
        });
    });

    // ── getDiff ──────────────────────────────────────────────

    describe('getDiff', () => {
        const validIteration = {
            id: 1,
            sourceRefCommit: { commitId: 'head-sha-abc' },
            commonRefCommit: { commitId: 'base-sha-xyz' },
        };

        it('returns unified diff for an edited file', async () => {
            const svc = makeMockService({
                getPullRequestIterations: vi.fn().mockResolvedValue([validIteration]),
                getPullRequestIterationChanges: vi.fn().mockResolvedValue({
                    changeEntries: [{ item: { path: '/src/foo.ts' }, changeType: VersionControlChangeType.Edit }],
                }),
                getFileContent: vi.fn().mockImplementation((_repo: string, _path: string, commitId: string) =>
                    Promise.resolve(commitId === 'base-sha-xyz' ? 'old content\n' : 'new content\n'),
                ),
            });
            const a = new AdoPullRequestsAdapter(svc, 'my-project');
            const diff = await a.getDiff('repo-id', 42);
            expect(diff).toContain('---');
            expect(diff).toContain('+++');
            expect(diff).toContain('@@');
        });

        it('fails when the PR has no iterations', async () => {
            const svc = makeMockService({
                getPullRequestIterations: vi.fn().mockResolvedValue([]),
            });
            const a = new AdoPullRequestsAdapter(svc, 'my-project');
            await expect(a.getDiff('repo-id', 42)).rejects.toThrow(/PR #42.*no iterations/);
            expect(svc.getPullRequestIterationChanges).not.toHaveBeenCalled();
            expect(svc.getFileContent).not.toHaveBeenCalled();
        });

        it('fails when the iteration is missing its commits', async () => {
            const svc = makeMockService({
                getPullRequestIterations: vi.fn().mockResolvedValue([{ id: 1, sourceRefCommit: { commitId: 'h' } }]),
            });
            const a = new AdoPullRequestsAdapter(svc, 'my-project');
            await expect(a.getDiff('repo-id', 42)).rejects.toThrow(/no base commit/);
        });

        it('pages through every iteration change', async () => {
            const entry = (i: number) => ({ item: { path: `/f${i}.ts` }, changeType: VersionControlChangeType.Add });
            const changes = vi.fn()
                .mockResolvedValueOnce({ changeEntries: Array.from({ length: 100 }, (_, i) => entry(i)), nextSkip: 100 })
                .mockResolvedValueOnce({ changeEntries: Array.from({ length: 50 }, (_, i) => entry(100 + i)), nextSkip: 0 });
            const svc = makeMockService({
                getPullRequestIterations: vi.fn().mockResolvedValue([validIteration]),
                getPullRequestIterationChanges: changes,
                getFileContent: vi.fn().mockResolvedValue('x\n'),
            });
            const diff = await new AdoPullRequestsAdapter(svc, 'my-project').getDiff('repo-id', 42);
            expect(changes.mock.calls.map(c => c.slice(4))).toEqual([[1000, 0], [1000, 100]]);
            expect(svc.getFileContent).toHaveBeenCalledTimes(150);
            expect(diff).toContain('b/f149.ts');
        });

        it('lists a rename once, not also as a delete of the old path', async () => {
            const svc = makeMockService({
                getPullRequestIterations: vi.fn().mockResolvedValue([validIteration]),
                getPullRequestIterationChanges: vi.fn().mockResolvedValue({ changeEntries: [
                    { item: { path: '/src/new.ts' }, originalPath: '/src/old.ts', changeType: VersionControlChangeType.Rename | VersionControlChangeType.Edit },
                    { item: { path: '/src/old.ts' }, changeType: VersionControlChangeType.Delete | VersionControlChangeType.SourceRename },
                ] }),
                getFileContent: vi.fn().mockImplementation((_r: string, _p: string, sha: string) => Promise.resolve(sha === 'base-sha-xyz' ? 'a\n' : 'b\n')),
            });
            const diff = await new AdoPullRequestsAdapter(svc, 'my-project').getDiff('repo-id', 42);
            expect(diff.match(/^diff --git /gm)).toHaveLength(1);
            expect(diff).toContain('a/src/old.ts');
            expect(diff).toContain('b/src/new.ts');
        });

        it('retries a dropped read and fails when it keeps failing', async () => {
            const flaky = vi.fn()
                .mockRejectedValueOnce(new Error('socket hang up'))
                .mockResolvedValue('content\n');
            const svc = makeMockService({
                getPullRequestIterations: vi.fn().mockResolvedValue([validIteration]),
                getPullRequestIterationChanges: vi.fn().mockResolvedValue({ changeEntries: [{ item: { path: '/a.ts' }, changeType: VersionControlChangeType.Add }] }),
                getFileContent: flaky,
            });
            const a = new AdoPullRequestsAdapter(svc, 'my-project');
            expect(await a.getDiff('repo-id', 42)).toContain('b/a.ts');
            expect(flaky).toHaveBeenCalledTimes(2);

            flaky.mockReset().mockRejectedValue(new Error('socket hang up'));
            await expect(a.getDiff('repo-id', 42)).rejects.toThrow(/PR #42: socket hang up/);
            expect(flaky).toHaveBeenCalledTimes(3);

            flaky.mockReset().mockRejectedValue(Object.assign(new Error('HTTP 404'), { statusCode: 404 }));
            await expect(a.getDiff('repo-id', 42)).rejects.toThrow(/HTTP 404/);
            expect(flaky).toHaveBeenCalledTimes(1);
        });

        it('returns empty string when no change entries', async () => {
            const svc = makeMockService({
                getPullRequestIterations: vi.fn().mockResolvedValue([validIteration]),
                getPullRequestIterationChanges: vi.fn().mockResolvedValue({ changeEntries: [] }),
            });
            const a = new AdoPullRequestsAdapter(svc, 'my-project');
            const diff = await a.getDiff('repo-id', 42);
            expect(diff).toBe('');
            expect(svc.getFileContent).not.toHaveBeenCalled();
        });

        it('added file — base content is empty, old header shows /dev/null', async () => {
            const svc = makeMockService({
                getPullRequestIterations: vi.fn().mockResolvedValue([validIteration]),
                getPullRequestIterationChanges: vi.fn().mockResolvedValue({
                    changeEntries: [{ item: { path: '/src/new-file.ts' }, changeType: VersionControlChangeType.Add }],
                }),
                getFileContent: vi.fn().mockResolvedValue('brand new content\n'),
            });
            const a = new AdoPullRequestsAdapter(svc, 'my-project');
            const diff = await a.getDiff('repo-id', 42);
            // Only called once (head), not for base
            expect(svc.getFileContent).toHaveBeenCalledTimes(1);
            expect(diff).toContain('/dev/null');
        });

        it('deleted file — head content is empty, new header shows /dev/null', async () => {
            const svc = makeMockService({
                getPullRequestIterations: vi.fn().mockResolvedValue([validIteration]),
                getPullRequestIterationChanges: vi.fn().mockResolvedValue({
                    changeEntries: [{ item: { path: '/src/old-file.ts' }, changeType: VersionControlChangeType.Delete }],
                }),
                getFileContent: vi.fn().mockResolvedValue('deleted content\n'),
            });
            const a = new AdoPullRequestsAdapter(svc, 'my-project');
            const diff = await a.getDiff('repo-id', 42);
            // Only called once (base), not for head
            expect(svc.getFileContent).toHaveBeenCalledTimes(1);
            expect(diff).toContain('/dev/null');
        });

        it('renamed file — originalPath in --- header, new path in +++ header', async () => {
            const svc = makeMockService({
                getPullRequestIterations: vi.fn().mockResolvedValue([validIteration]),
                getPullRequestIterationChanges: vi.fn().mockResolvedValue({
                    changeEntries: [{
                        item: { path: '/src/renamed.ts', originalPath: '/src/original.ts' },
                        changeType: VersionControlChangeType.Rename,
                    }],
                }),
                getFileContent: vi.fn().mockResolvedValue('content\n'),
            });
            const a = new AdoPullRequestsAdapter(svc, 'my-project');
            const diff = await a.getDiff('repo-id', 42);
            expect(diff).toContain('a/src/original.ts');
            expect(diff).toContain('b/src/renamed.ts');
        });

        it('reports a service error instead of an empty diff', async () => {
            const svc = makeMockService({
                getPullRequestIterations: vi.fn().mockRejectedValue(new Error('network timeout')),
            });
            const a = new AdoPullRequestsAdapter(svc, 'my-project');
            await expect(a.getDiff('repo-id', 42)).rejects.toThrow(/network timeout/);
            const warnCalls = (mockLogger.warn as ReturnType<typeof vi.fn>).mock.calls.map((c: unknown[]) => c[1] as string);
            expect(warnCalls.some(m => m.includes('getDiff failed') && m.includes('network timeout'))).toBe(true);
        });
    });

    // ── getCommits ───────────────────────────────────────────

    describe('getCommits', () => {
        it('maps ADO commits to canonical PullRequestCommit', async () => {
            const commits = await adapter.getCommits('repo-id', 42);
            expect(commits).toHaveLength(1);
            const commit = commits[0];
            expect(commit.id).toBe('abc1234deadbeef0000000000000000000000000');
            expect(commit.shortId).toBe('abc1234');
            expect(commit.subject).toBe('feat: stream JSONL parser');
            expect(commit.message).toBe('feat: stream JSONL parser\n\nMore details.');
            expect(commit.author.displayName).toBe('Alice');
            expect(commit.author.email).toBe('alice@example.com');
            expect(commit.committer?.displayName).toBe('Alice');
            expect(commit.authoredAt).toEqual(new Date('2024-01-04T12:34:56Z'));
            expect(commit.committedAt).toEqual(new Date('2024-01-04T12:34:56Z'));
            expect(commit.url).toBe('https://dev.azure.com/org/proj/_git/repo/commit/abc1234');
            expect(service.getPullRequestCommits).toHaveBeenCalledWith('repo-id', 42, 'my-project');
        });

        it('uses constructor repo override instead of repositoryId', async () => {
            const svc = makeMockService();
            const adapterWithRepo = new AdoPullRequestsAdapter(svc, 'my-project', 'my-repo');
            await adapterWithRepo.getCommits('ws-48cyxk', 99);
            expect(svc.getPullRequestCommits).toHaveBeenCalledWith('my-repo', 99, 'my-project');
        });

        it('returns an empty array when ADO returns no commits', async () => {
            const svc = makeMockService({
                getPullRequestCommits: vi.fn().mockResolvedValue([]),
            });
            const a = new AdoPullRequestsAdapter(svc, 'my-project');
            const commits = await a.getCommits('repo-id', 42);
            expect(commits).toEqual([]);
        });
    });

    // ── getChecks ────────────────────────────────────────────

    describe('getChecks', () => {
        // The PR read carries no head here, so the head comes from iterations;
        // the PR-payload head path has its own test below.
        const makeChecksService = (overrides: Parameters<typeof makeMockService>[0] = {}) => makeMockService({
            getPullRequestById: vi.fn().mockResolvedValue({ ...mockAdoPr, lastMergeSourceCommit: undefined }),
            ...overrides,
        });

        it('takes the head commit from the shared PR read and fetches both status sources at once', async () => {
            let releaseStatuses!: (v: unknown[]) => void;
            const svc = makeMockService({
                getPullRequestById: vi.fn().mockResolvedValue({ ...mockAdoPr, lastMergeSourceCommit: { commitId: 'pr-head' } }),
                getPullRequestStatuses: vi.fn().mockReturnValue(new Promise(resolve => { releaseStatuses = resolve; })),
                getPullRequestIterations: vi.fn(),
                getCommitStatuses: vi.fn().mockResolvedValue([sampleCommitStatus]),
            });
            const a = new AdoPullRequestsAdapter(svc, 'my-project');
            await a.getPullRequest('repo-id', 42);
            const pending = a.getChecks('repo-id', 42);
            // Commit statuses start while PR statuses are still in flight.
            await vi.waitFor(() => expect(svc.getCommitStatuses).toHaveBeenCalledWith('repo-id', 'pr-head', 'my-project', false, undefined));
            releaseStatuses([samplePrStatus]);
            expect(await pending).toHaveLength(2);
            expect(svc.getPullRequestIterations).not.toHaveBeenCalled();
            // Detail and checks shared one PR read.
            expect(svc.getPullRequestById).toHaveBeenCalledOnce();
        });

        const samplePrStatus = {
            id: 7001,
            state: 2, // Succeeded
            description: 'Build succeeded',
            targetUrl: 'https://example.com/builds/7001',
            creationDate: new Date('2024-02-01T10:00:00Z'),
            updatedDate: new Date('2024-02-01T10:03:00Z'),
            context: { genre: 'ci', name: 'build' },
        };

        const sampleCommitStatus = {
            id: 8001,
            state: 3, // Failed
            description: 'Lint failed',
            targetUrl: 'https://example.com/lint/8001',
            creationDate: new Date('2024-02-01T11:00:00Z'),
            updatedDate: new Date('2024-02-01T11:00:30Z'),
            context: { genre: 'ci', name: 'lint' },
        };

        const iteration = {
            id: 1,
            sourceRefCommit: { commitId: 'head-sha-checks' },
            commonRefCommit: { commitId: 'base-sha-checks' },
        };

        it('maps PR statuses and commit statuses into the canonical PullRequestCheck shape', async () => {
            const svc = makeChecksService({
                getPullRequestStatuses: vi.fn().mockResolvedValue([samplePrStatus]),
                getPullRequestIterations: vi.fn().mockResolvedValue([iteration]),
                getCommitStatuses: vi.fn().mockResolvedValue([sampleCommitStatus]),
            });
            const a = new AdoPullRequestsAdapter(svc, 'my-project');
            const checks = await a.getChecks('repo-id', 42);

            expect(svc.getPullRequestStatuses).toHaveBeenCalledWith('repo-id', 42, 'my-project', false, undefined);
            expect(svc.getCommitStatuses).toHaveBeenCalledWith('repo-id', 'head-sha-checks', 'my-project', false, undefined);
            expect(checks).toHaveLength(2);

            const prCheck = checks.find(c => c.source === 'check');
            expect(prCheck).toBeDefined();
            expect(prCheck!.id).toBe('pr-status-7001');
            expect(prCheck!.name).toBe('ci/build');
            expect(prCheck!.group).toBe('ci');
            expect(prCheck!.status).toBe('success');
            expect(prCheck!.description).toBe('Build succeeded');
            expect(prCheck!.detailsUrl).toBe('https://example.com/builds/7001');
            expect(prCheck!.durationMs).toBe(3 * 60 * 1000);

            const commitCheck = checks.find(c => c.source === 'status');
            expect(commitCheck).toBeDefined();
            expect(commitCheck!.id).toBe('commit-status-8001');
            expect(commitCheck!.name).toBe('ci/lint');
            expect(commitCheck!.status).toBe('failure');
        });

        it.each([
            [0, 'pending'],                  // NotSet
            [1, 'running'],                  // Pending
            [2, 'success'],                  // Succeeded
            [3, 'failure'],                  // Failed
            [4, 'failure'],                  // Error
            [5, 'skipped'],                  // NotApplicable
            [6, 'warning'],                  // PartiallySucceeded
            [99 as unknown as number, 'unknown'],
        ] as const)('maps ADO state %d to %s', async (state, expected) => {
            const svc = makeChecksService({
                getPullRequestStatuses: vi.fn().mockResolvedValue([{ ...samplePrStatus, state }]),
            });
            const a = new AdoPullRequestsAdapter(svc, 'my-project');
            const [check] = await a.getChecks('repo-id', 42);
            expect(check.status).toBe(expected);
        });

        it('dedupes (source, name) keeping the most recently updated entry', async () => {
            const older = {
                ...samplePrStatus,
                id: 1,
                updatedDate: new Date('2024-02-01T09:00:00Z'),
                description: 'older',
            };
            const newer = {
                ...samplePrStatus,
                id: 2,
                updatedDate: new Date('2024-02-01T10:00:00Z'),
                description: 'newer',
            };
            const svc = makeChecksService({
                getPullRequestStatuses: vi.fn().mockResolvedValue([older, newer]),
            });
            const a = new AdoPullRequestsAdapter(svc, 'my-project');
            const checks = await a.getChecks('repo-id', 42);
            expect(checks).toHaveLength(1);
            expect(checks[0].description).toBe('newer');
        });

        it('returns PR statuses even when iteration lookup fails', async () => {
            const svc = makeChecksService({
                getPullRequestStatuses: vi.fn().mockResolvedValue([samplePrStatus]),
                getPullRequestIterations: vi.fn().mockRejectedValue(new Error('boom')),
            });
            const a = new AdoPullRequestsAdapter(svc, 'my-project');
            const checks = await a.getChecks('repo-id', 42);
            expect(checks).toHaveLength(1);
            expect(checks[0].source).toBe('check');
        });

        it('skips commit status fetch when no iterations are returned', async () => {
            const svc = makeChecksService({
                getPullRequestStatuses: vi.fn().mockResolvedValue([]),
                getPullRequestIterations: vi.fn().mockResolvedValue([]),
            });
            const a = new AdoPullRequestsAdapter(svc, 'my-project');
            const checks = await a.getChecks('repo-id', 42);
            expect(checks).toEqual([]);
            expect(svc.getCommitStatuses).not.toHaveBeenCalled();
        });

        it('uses constructor repo override instead of repositoryId', async () => {
            const svc = makeChecksService({
                getPullRequestStatuses: vi.fn().mockResolvedValue([samplePrStatus]),
                getPullRequestIterations: vi.fn().mockResolvedValue([iteration]),
                getCommitStatuses: vi.fn().mockResolvedValue([]),
            });
            const a = new AdoPullRequestsAdapter(svc, 'my-project', 'my-repo');
            await a.getChecks('ws-48cyxk', 99);
            expect(svc.getPullRequestStatuses).toHaveBeenCalledWith('my-repo', 99, 'my-project', false, undefined);
            expect(svc.getCommitStatuses).toHaveBeenCalledWith('my-repo', 'head-sha-checks', 'my-project', false, undefined);
        });

        it('falls back to a sensible name when context is missing', async () => {
            const svc = makeChecksService({
                getPullRequestStatuses: vi.fn().mockResolvedValue([{
                    ...samplePrStatus,
                    context: undefined,
                }]),
            });
            const a = new AdoPullRequestsAdapter(svc, 'my-project');
            const [check] = await a.getChecks('repo-id', 42);
            expect(check.name).toBe('status-7001');
        });
    });

    // ── URL mapping ────────────────────────────────────────────

    describe('URL mapping', () => {
        it('uses _links.web.href for url when available', async () => {
            const prWithWebLink = {
                ...mockAdoPr,
                url: 'https://dev.azure.com/org/proj/_apis/git/repositories/repo-guid/pullRequests/42',
                _links: { web: { href: 'https://dev.azure.com/org/proj/_git/repo/pullrequest/42' } },
            };
            const svc = makeMockService({
                listPullRequests: vi.fn().mockResolvedValue([prWithWebLink]),
            });
            const a = new AdoPullRequestsAdapter(svc, 'my-project');
            const [pr] = await a.listPullRequests('repo-id');
            expect(pr.url).toBe('https://dev.azure.com/org/proj/_git/repo/pullrequest/42');
        });

        it('constructs web URL from repository.webUrl when _links.web.href is absent', async () => {
            const prWithRepoWebUrl = {
                ...mockAdoPr,
                url: 'https://dev.azure.com/org/proj/_apis/git/repositories/repo-guid/pullRequests/42',
                _links: {},
                repository: { webUrl: 'https://dev.azure.com/org/proj/_git/my-repo', name: 'my-repo' },
            };
            const svc = makeMockService({
                listPullRequests: vi.fn().mockResolvedValue([prWithRepoWebUrl]),
            });
            const a = new AdoPullRequestsAdapter(svc, 'my-project');
            const [pr] = await a.listPullRequests('repo-id');
            expect(pr.url).toBe('https://dev.azure.com/org/proj/_git/my-repo/pullrequest/42');
        });

        it('converts API URL to web URL using repository.name when webUrl is absent', async () => {
            const prWithRepoName = {
                ...mockAdoPr,
                url: 'https://dev.azure.com/org/proj/_apis/git/repositories/repo-guid/pullRequests/42',
                _links: {},
                repository: { name: 'my-repo' },
            };
            const svc = makeMockService({
                listPullRequests: vi.fn().mockResolvedValue([prWithRepoName]),
            });
            const a = new AdoPullRequestsAdapter(svc, 'my-project');
            const [pr] = await a.listPullRequests('repo-id');
            expect(pr.url).toBe('https://dev.azure.com/org/proj/_git/my-repo/pullrequest/42');
        });

        it('never returns an API URL for the web link (regression)', async () => {
            const prApiUrlOnly = {
                ...mockAdoPr,
                url: 'https://dev.azure.com/org/proj/_apis/git/repositories/repo-guid/pullRequests/42',
                _links: {},
                repository: { name: 'my-repo' },
            };
            const svc = makeMockService({
                listPullRequests: vi.fn().mockResolvedValue([prApiUrlOnly]),
            });
            const a = new AdoPullRequestsAdapter(svc, 'my-project');
            const [pr] = await a.listPullRequests('repo-id');
            expect(pr.url).not.toContain('/_apis/');
        });

        it('falls back to pr.url when no repository info is available to construct web URL', async () => {
            const prNoRepoInfo = {
                ...mockAdoPr,
                pullRequestId: undefined,
                url: 'https://dev.azure.com/org/proj/_apis/git/repositories/repo-guid/pullRequests/42',
                _links: {},
            };
            const svc = makeMockService({
                listPullRequests: vi.fn().mockResolvedValue([prNoRepoInfo]),
            });
            const a = new AdoPullRequestsAdapter(svc, 'my-project');
            const [pr] = await a.listPullRequests('repo-id');
            expect(pr.url).toBe('https://dev.azure.com/org/proj/_apis/git/repositories/repo-guid/pullRequests/42');
        });

        it('defaults to empty string when both _links.web.href and url are missing', async () => {
            const prNoUrl = { ...mockAdoPr, url: undefined, _links: {} };
            const svc = makeMockService({
                listPullRequests: vi.fn().mockResolvedValue([prNoUrl]),
            });
            const a = new AdoPullRequestsAdapter(svc, 'my-project');
            const [pr] = await a.listPullRequests('repo-id');
            expect(pr.url).toBe('');
        });
    });

    // ── vote mapping ─────────────────────────────────────────

    describe('vote mapping', () => {
        it.each([
            [10, 'approved'],
            [5, 'approved-with-suggestions'],
            [-10, 'rejected'],
            [-5, 'waiting-for-author'],
            [0, 'no-vote'],
            [undefined, 'no-vote'],
        ])('maps ADO vote %s to %s', async (vote, expected) => {
            const overriddenService = makeMockService({
                listPullRequests: vi.fn().mockResolvedValue([{
                    ...mockAdoPr,
                    reviewers: [{ ...mockAdoReviewer, vote }],
                }]),
            });
            const a = new AdoPullRequestsAdapter(overriddenService);
            const [pr] = await a.listPullRequests('repo-id');
            expect(pr.reviewers[0].vote).toBe(expected);
        });
    });

    // ── status mapping ───────────────────────────────────────

    describe('status mapping', () => {
        it.each([
            [{ status: 1, isDraft: false }, 'open'],
            [{ status: 3, isDraft: false }, 'merged'],
            [{ status: 2, isDraft: false }, 'closed'],
            [{ status: 1, isDraft: true }, 'draft'],
        ])('maps ADO status to %s', async (prOverride, expected) => {
            const overriddenService = makeMockService({
                listPullRequests: vi.fn().mockResolvedValue([{ ...mockAdoPr, ...prOverride }]),
            });
            const a = new AdoPullRequestsAdapter(overriddenService);
            const [pr] = await a.listPullRequests('repo-id');
            expect(pr.status).toBe(expected);
        });
    });

    // ── repo override (regression: workspace ID vs ADO repo name) ──

    describe('repo override', () => {
        it('uses constructor repo instead of repositoryId for service calls', async () => {
            const svc = makeMockService();
            const adapterWithRepo = new AdoPullRequestsAdapter(svc, 'my-project', 'my-repo');

            await adapterWithRepo.listPullRequests('ws-48cyxk');
            expect(svc.listPullRequests).toHaveBeenCalledWith('my-repo', expect.any(Object), 'my-project', undefined, undefined);

            await adapterWithRepo.createPullRequest('ws-48cyxk', { title: 'T', description: '', sourceBranch: 'a', targetBranch: 'b' });
            expect(svc.createPullRequest).toHaveBeenCalledWith('my-repo', expect.any(Object), 'my-project');

            await adapterWithRepo.updatePullRequest('ws-48cyxk', 1, { title: 'U' });
            expect(svc.updatePullRequest).toHaveBeenCalledWith('my-repo', 1, expect.any(Object), 'my-project');

            await adapterWithRepo.getThreads('ws-48cyxk', 1);
            expect(svc.getThreads).toHaveBeenCalledWith('my-repo', 1, 'my-project');

            await adapterWithRepo.createThread('ws-48cyxk', 1, 'hi');
            expect(svc.createThread).toHaveBeenCalledWith('my-repo', 1, expect.any(Object), 'my-project');

            // Reviewers come from the PR payload (project-scoped read).
            await adapterWithRepo.getReviewers('ws-48cyxk', 1);
            expect(svc.getPullRequestById).toHaveBeenCalledWith(1, 'my-project');

            await adapterWithRepo.getCommits('ws-48cyxk', 1);
            expect(svc.getPullRequestCommits).toHaveBeenCalledWith('my-repo', 1, 'my-project');

            await adapterWithRepo.addReviewers('ws-48cyxk', 1, ['u1']);
            expect(svc.addReviewers).toHaveBeenCalledWith('my-repo', 1, [{ id: 'u1' }], 'my-project');
        });

        it('falls back to repositoryId when repo is not set', async () => {
            const svc = makeMockService();
            const adapterNoRepo = new AdoPullRequestsAdapter(svc, 'my-project');

            await adapterNoRepo.listPullRequests('fallback-repo');
            expect(svc.listPullRequests).toHaveBeenCalledWith('fallback-repo', expect.any(Object), 'my-project', undefined, undefined);

            await adapterNoRepo.getCommits('fallback-repo', 1);
            expect(svc.getPullRequestCommits).toHaveBeenCalledWith('fallback-repo', 1, 'my-project');
        });

        it('preserves repositoryId in mapped PullRequest even when repo override is used', async () => {
            const svc = makeMockService();
            const adapterWithRepo = new AdoPullRequestsAdapter(svc, 'my-project', 'my-repo');

            const [pr] = await adapterWithRepo.listPullRequests('ws-48cyxk');
            expect(pr.repositoryId).toBe('ws-48cyxk');
        });

        it('getDiff uses constructor repo instead of repositoryId for all service calls', async () => {
            const validIteration = {
                id: 1,
                sourceRefCommit: { commitId: 'head-sha' },
                commonRefCommit: { commitId: 'base-sha' },
            };
            const svc = makeMockService({
                getPullRequestIterations: vi.fn().mockResolvedValue([validIteration]),
                getPullRequestIterationChanges: vi.fn().mockResolvedValue({
                    changeEntries: [{ item: { path: '/src/foo.ts' }, changeType: VersionControlChangeType.Edit }],
                }),
                getFileContent: vi.fn().mockResolvedValue('content\n'),
            });
            const adapterWithRepo = new AdoPullRequestsAdapter(svc, 'my-project', 'my-repo');

            await adapterWithRepo.getDiff('ws-48cyxk', 99);

            // All three service calls must use 'my-repo', not the workspace id 'ws-48cyxk'
            expect(svc.getPullRequestIterations).toHaveBeenCalledWith('my-repo', 99, 'my-project', true);
            expect(svc.getPullRequestIterationChanges).toHaveBeenCalledWith('my-repo', 99, 1, 'my-project', 1000, 0);
            expect(svc.getFileContent).toHaveBeenCalledWith('my-repo', expect.any(String), expect.any(String), 'my-project', true);
        });

        it('getDiff falls back to repositoryId when repo is not set', async () => {
            const validIteration = {
                id: 1,
                sourceRefCommit: { commitId: 'head-sha' },
                commonRefCommit: { commitId: 'base-sha' },
            };
            const svc = makeMockService({
                getPullRequestIterations: vi.fn().mockResolvedValue([validIteration]),
                getPullRequestIterationChanges: vi.fn().mockResolvedValue({
                    changeEntries: [{ item: { path: '/src/foo.ts' }, changeType: VersionControlChangeType.Edit }],
                }),
                getFileContent: vi.fn().mockResolvedValue('content\n'),
            });
            const adapterNoRepo = new AdoPullRequestsAdapter(svc, 'my-project');

            await adapterNoRepo.getDiff('fallback-repo', 99);

            expect(svc.getPullRequestIterations).toHaveBeenCalledWith('fallback-repo', 99, 'my-project', true);
            expect(svc.getPullRequestIterationChanges).toHaveBeenCalledWith('fallback-repo', 99, 1, 'my-project', 1000, 0);
            expect(svc.getFileContent).toHaveBeenCalledWith('fallback-repo', expect.any(String), expect.any(String), 'my-project', true);
        });
    });

    // ── logging ──────────────────────────────────────────────

    describe('logging', () => {
        it('logs info with resolved adoCriteria when listing PRs', async () => {
            await adapter.listPullRequests('repo-id', { sourceBranch: 'feature', targetBranch: 'main' });

            const infoCalls = (mockLogger.info as ReturnType<typeof vi.fn>).mock.calls.map((c: unknown[]) => c[1] as string);
            expect(infoCalls.some(m => m.includes('listPullRequests') && m.includes('sourceRefName') && m.includes('targetRefName'))).toBe(true);
        });

        it('logs info with result count after listing PRs', async () => {
            await adapter.listPullRequests('repo-id');

            const infoCalls = (mockLogger.info as ReturnType<typeof vi.fn>).mock.calls.map((c: unknown[]) => c[1] as string);
            expect(infoCalls.some(m => m.includes('listPullRequests') && m.includes('mapped') && m.includes('PR(s)'))).toBe(true);
        });

        it('logs info warning when criteria.status is unrecognized', async () => {
            await adapter.listPullRequests('repo-id', { status: 'unknown-value' });

            const infoCalls = (mockLogger.info as ReturnType<typeof vi.fn>).mock.calls.map((c: unknown[]) => c[1] as string);
            expect(infoCalls.some(m => m.includes('criteria.status') && m.includes('unknown-value') && m.includes('not a recognized value'))).toBe(true);
        });

        it('logs info with PR details when getting a single PR', async () => {
            await adapter.getPullRequest('repo-id', 42);

            const infoCalls = (mockLogger.info as ReturnType<typeof vi.fn>).mock.calls.map((c: unknown[]) => c[1] as string);
            expect(infoCalls.some(m => m.includes('getPullRequest') && m.includes('42'))).toBe(true);
        });

        it('does not use debug level for ADO operations (regression)', async () => {
            (mockLogger.debug as ReturnType<typeof vi.fn>).mockClear();
            await adapter.listPullRequests('repo-id');
            await adapter.getPullRequest('repo-id', 42);

            const debugCalls = (mockLogger.debug as ReturnType<typeof vi.fn>).mock.calls;
            expect(debugCalls.length).toBe(0);
        });
    });

    // ── auto-complete (auto-merge) mapping (AC-04) ───────────
    describe('mapAdoAutoMerge', () => {
        const setBy = { id: 'user-9', displayName: 'Dana', uniqueName: 'dana@example.com' };
        function prWith(overrides: Partial<GitPullRequest>): GitPullRequest {
            return { ...mockAdoPr, ...overrides } as unknown as GitPullRequest;
        }

        it('reports not-enabled when autoCompleteSetBy is absent (off)', () => {
            expect(mapAdoAutoMerge(prWith({}))).toEqual({ enabled: false, state: 'not-enabled' });
        });

        it('reports armed with enabledBy + merge method when set and merge succeeded (on)', () => {
            const result = mapAdoAutoMerge(prWith({
                autoCompleteSetBy: setBy,
                completionOptions: { mergeStrategy: GitPullRequestMergeStrategy.Squash },
                mergeStatus: PullRequestAsyncStatus.Succeeded,
            }));
            expect(result.enabled).toBe(true);
            expect(result.state).toBe('armed');
            expect(result.mergeMethod).toBe('squash');
            expect(result.enabledBy).toEqual({
                id: 'user-9',
                displayName: 'Dana',
                email: 'dana@example.com',
                avatarUrl: undefined,
            });
            expect(result.blockedReason).toBeUndefined();
        });

        it('reports armed when mergeStatus is NotSet/unknown', () => {
            const result = mapAdoAutoMerge(prWith({
                autoCompleteSetBy: setBy,
                completionOptions: { mergeStrategy: GitPullRequestMergeStrategy.NoFastForward },
            }));
            expect(result.state).toBe('armed');
            expect(result.mergeMethod).toBe('merge');
        });

        it('falls back to squash via deprecated squashMerge flag', () => {
            const result = mapAdoAutoMerge(prWith({
                autoCompleteSetBy: setBy,
                completionOptions: { squashMerge: true },
                mergeStatus: PullRequestAsyncStatus.Succeeded,
            }));
            expect(result.mergeMethod).toBe('squash');
        });

        it('reports queued when the merge is queued', () => {
            const result = mapAdoAutoMerge(prWith({
                autoCompleteSetBy: setBy,
                mergeStatus: PullRequestAsyncStatus.Queued,
            }));
            expect(result).toMatchObject({ enabled: true, state: 'queued' });
        });

        it('reports blocked/conflicts on merge conflicts (blocked)', () => {
            const result = mapAdoAutoMerge(prWith({
                autoCompleteSetBy: setBy,
                mergeStatus: PullRequestAsyncStatus.Conflicts,
            }));
            expect(result).toMatchObject({ enabled: true, state: 'blocked', blockedReason: 'conflicts' });
        });

        it('reports blocked/pending-review when rejected by policy', () => {
            const result = mapAdoAutoMerge(prWith({
                autoCompleteSetBy: setBy,
                mergeStatus: PullRequestAsyncStatus.RejectedByPolicy,
            }));
            expect(result).toMatchObject({ state: 'blocked', blockedReason: 'pending-review' });
        });

        it('reports generic blocked on merge failure', () => {
            const result = mapAdoAutoMerge(prWith({
                autoCompleteSetBy: setBy,
                mergeStatus: PullRequestAsyncStatus.Failure,
            }));
            expect(result).toMatchObject({ state: 'blocked', blockedReason: 'blocked' });
        });

        it('surfaces autoMerge through getPullRequest', async () => {
            service = makeMockService({
                getPullRequestById: vi.fn().mockResolvedValue(prWith({
                    autoCompleteSetBy: setBy,
                    completionOptions: { mergeStrategy: GitPullRequestMergeStrategy.Rebase },
                    mergeStatus: PullRequestAsyncStatus.Queued,
                })),
            });
            adapter = new AdoPullRequestsAdapter(service, 'my-project');
            const pr = await adapter.getPullRequest('repo-id', 42);
            expect(pr.autoMerge).toMatchObject({ enabled: true, state: 'queued', mergeMethod: 'rebase' });
        });
    });
});

describe('AdoPullRequestsAdapter build validation policies', () => {
    const prInProject = {
        ...mockAdoPr,
        repository: { ...(mockAdoPr as { repository?: object }).repository, project: { id: 'proj-guid' }, webUrl: 'https://dev.azure.com/org/proj/_git/repo' },
    };
    const buildPolicy = (over: Record<string, unknown> = {}) => ({
        evaluationId: 'eval-1',
        status: 'rejected',
        startedDate: '2024-02-01T10:00:00Z',
        completedDate: '2024-02-01T10:05:00Z',
        configuration: {
            id: 3, isEnabled: true, isBlocking: true,
            type: { id: '0609b952-1397-4640-95ec-e00a01b2c241', displayName: 'Build' },
            settings: { displayName: 'PR build', buildDefinitionId: 12 },
        },
        context: { buildId: 555 },
        ...over,
    });

    it('lists build validation policies as checks, with a link to the build', async () => {
        const getPolicyEvaluations = vi.fn().mockResolvedValue([
            buildPolicy(),
            buildPolicy({ evaluationId: 'eval-2', status: 'notApplicable' }),
            { evaluationId: 'eval-3', status: 'approved', configuration: { id: 4, isEnabled: true, type: { id: 'fa4e907d-c16b-4a4c-9dfa-4906e5d171dd', displayName: 'Minimum number of reviewers' }, settings: {} } },
        ]);
        const svc = makeMockService({ getPullRequestById: vi.fn().mockResolvedValue(prInProject), getPolicyEvaluations });
        const checks = await new AdoPullRequestsAdapter(svc, 'my-project').getChecks('repo-id', 42);

        expect(getPolicyEvaluations).toHaveBeenCalledWith('proj-guid', 42, 'my-project', undefined);
        expect(checks).toHaveLength(1);
        expect(checks[0]).toMatchObject({
            id: 'policy-eval-1', name: 'PR build', group: 'Build validation', status: 'failure', source: 'check',
            detailsUrl: 'https://dev.azure.com/org/proj/_build/results?buildId=555', durationMs: 300_000,
        });
    });

    it('maps numeric statuses, expired builds and optional policies', () => {
        expect(mapAdoPolicyCheck(buildPolicy({ status: 1 }))?.status).toBe('running');
        expect(mapAdoPolicyCheck(buildPolicy({ status: 0 }))?.status).toBe('pending');
        expect(mapAdoPolicyCheck(buildPolicy({ status: 2 }))?.status).toBe('success');
        expect(mapAdoPolicyCheck(buildPolicy({ status: 4 }))).toBeNull();
        const expired = mapAdoPolicyCheck(buildPolicy({ status: 'approved', context: { buildId: 1, isExpired: true } }));
        expect(expired?.status).toBe('warning');
        expect(expired?.description).toContain('Expired');
        const optional = buildPolicy();
        optional.configuration.isBlocking = false;
        expect(mapAdoPolicyCheck(optional)?.description).toBe('Optional');
        const disabled = buildPolicy();
        disabled.configuration.isEnabled = false;
        expect(mapAdoPolicyCheck(disabled)).toBeNull();
    });

    it('skips policies on head-pinned reads and when the policy read fails', async () => {
        const getPolicyEvaluations = vi.fn().mockRejectedValue(new Error('403'));
        const svc = makeMockService({ getPullRequestById: vi.fn().mockResolvedValue(prInProject), getPolicyEvaluations });
        await expect(new AdoPullRequestsAdapter(svc, 'my-project').getChecks('repo-id', 42)).resolves.toEqual([]);

        const pinnedSvc = makeMockService({
            getPullRequestIterations: vi.fn().mockResolvedValue([{ id: 1, sourceRefCommit: { commitId: 'h' } }]),
            getPolicyEvaluations,
        });
        getPolicyEvaluations.mockClear();
        await new AdoPullRequestsAdapter(pinnedSvc, 'my-project').getChecks('repo-id', 42, 'h');
        expect(getPolicyEvaluations).not.toHaveBeenCalled();
    });
});
