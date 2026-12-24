import { describe, expect, it, vi } from 'vitest';
import { ChecksState, PullRequestState } from '@plusplusoneplusplus/coc-api';
import { GitHubRateLimitError } from '@plusplusoneplusplus/coc-native';
import { resolveCanonicalOriginId } from '@plusplusoneplusplus/coc-shared';
import { checksState, createChatPullRequests, pullRequestUrlFor } from '../../src/server/rpc/chat-pull-requests';

describe('pullRequestUrlFor', () => {
    it('builds GitHub and Azure DevOps pull request URLs from remotes', () => {
        expect(pullRequestUrlFor('https://github.com/o/r.git', '5')).toBe('https://github.com/o/r/pull/5');
        expect(pullRequestUrlFor('git@github.com:o/r.git', '5')).toBe('https://github.com/o/r/pull/5');
        expect(pullRequestUrlFor('https://org@dev.azure.com/org/proj/_git/repo', '9')).toBe('https://dev.azure.com/org/proj/_git/repo/pullrequest/9');
        expect(pullRequestUrlFor('git@ssh.dev.azure.com:v3/org/proj/repo', '9')).toBe('https://dev.azure.com/org/proj/_git/repo/pullrequest/9');
        expect(pullRequestUrlFor('https://gitlab.com/o/r', '1')).toBeUndefined();
    });
});

describe('checksState', () => {
    it('lets a failure win, then running checks, then success', () => {
        expect(checksState(['success', 'failure', 'running'])).toBe(ChecksState.FAILING);
        expect(checksState(['success', 'pending'])).toBe(ChecksState.PENDING);
        expect(checksState(['success', 'skipped'])).toBe(ChecksState.PASSING);
        expect(checksState([])).toBe(ChecksState.UNSPECIFIED);
    });
});

describe('createChatPullRequests', () => {
    const remote = 'https://github.com/o/r';
    const scope = resolveCanonicalOriginId({ remoteUrl: remote, workspaceId: 'ws1' });
    const rows = [
        { scope, pr_id: '12', task_id: 'task-1', created_at: '2026-12-13T02:00:00Z' },
        { scope, pr_id: '11', task_id: 'task-1', created_at: '2026-12-13T01:00:00Z' },
        { scope: 'gh_unknown', pr_id: '3', task_id: 'task-2', created_at: '2026-12-13T01:00:00Z' },
    ];
    const store = {
        getWorkspaces: async () => [{ id: 'ws1', name: 'r', rootPath: '/tmp/r', remoteUrl: remote }],
        getDatabase: () => ({ prepare: () => ({ all: () => rows }) }),
    } as never;

    it('reads bindings and states in the background, re-reading only open PRs', async () => {
        let clock = 0;
        const fetchStatus = vi.fn(async (pr: { number: number; url: string }) => ({
            status: pr.number === 12 ? 'open' as const : 'merged' as const, title: `PR ${pr.number}`, url: pr.url,
            ...(pr.number === 11 ? { additions: 30, deletions: 4, changedFiles: 2 } : {}),
        }));
        const fetchChecks = vi.fn(async () => ['success', 'running']);
        const prs = createChatPullRequests({ store, dataDir: '/tmp', fetchStatus, fetchChecks, now: () => clock });

        expect(prs.forChat('queue_task-1')).toEqual([]);
        await prs.refresh();
        const list = prs.forChat('queue_task-1');
        expect(list.map(p => [p.number, p.url, p.title, p.state, p.checks, p.repo, p.repoId])).toEqual([
            [12, 'https://github.com/o/r/pull/12', 'PR 12', PullRequestState.OPEN, ChecksState.PENDING, 'o/r', 'ws1'],
            [11, 'https://github.com/o/r/pull/11', 'PR 11', PullRequestState.MERGED, ChecksState.UNSPECIFIED, 'o/r', 'ws1'],
        ]);
        expect(list.map(p => p.diffStats && [p.diffStats.additions, p.diffStats.deletions, p.diffStats.changedFiles])).toEqual([undefined, [30, 4, 2]]);
        expect(prs.forChat('task-2')).toEqual([]);
        expect(fetchChecks).toHaveBeenCalledTimes(1);

        await prs.refresh(); // let the read forChat started finish
        clock = 61_000;
        await prs.refresh();
        expect(fetchStatus.mock.calls.map(([pr]) => pr.number)).toEqual([12, 11, 12]);
    });

    it('reads one chat\'s bindings and unsettled states on demand', async () => {
        let clock = 0;
        const fetchStatus = vi.fn(async (pr: { number: number; url: string }) => ({
            status: pr.number === 12 ? 'open' as const : 'merged' as const, title: `PR ${pr.number}`, url: pr.url,
        }));
        const prs = createChatPullRequests({ store, dataDir: '/tmp', fetchStatus, fetchChecks: vi.fn(async () => []), now: () => clock });
        expect((await prs.current('task-1')).map(p => [p.number, p.state])).toEqual([[12, PullRequestState.OPEN], [11, PullRequestState.MERGED]]);
        // Within the state interval nothing is re-read; after it only the open PR is.
        await prs.current('task-1');
        clock = 61_000;
        await prs.current('task-1');
        expect(fetchStatus.mock.calls.map(([pr]) => pr.number)).toEqual([12, 11, 12]);
        expect(await prs.current('task-2')).toEqual([]);
    });

    it('keeps the last known state when a read fails', async () => {
        const fetchStatus = vi.fn().mockRejectedValue(new Error('not signed in'));
        const prs = createChatPullRequests({ store, dataDir: '/tmp', fetchStatus, fetchChecks: vi.fn(), now: () => 0 });
        await prs.refresh();
        expect(prs.forChat('task-1').map(p => [p.number, p.state])).toEqual([[12, PullRequestState.UNSPECIFIED], [11, PullRequestState.UNSPECIFIED]]);
    });

    it('keeps the last state and pauses background reads until the limit resets', async () => {
        let clock = 0;
        const fetchStatus = vi.fn(async (pr: { number: number; url: string }) => ({
            status: 'open' as const, title: `PR ${pr.number}`, url: pr.url,
        }));
        const fetchChecks = vi.fn().mockResolvedValue(['success']);
        const prs = createChatPullRequests({ store, dataDir: '/tmp', fetchStatus, fetchChecks, now: () => clock });
        await prs.current('task-1');
        fetchChecks.mockRejectedValue(new GitHubRateLimitError(300_000));
        clock = 61_000;
        await prs.current('task-1');
        expect((await prs.current('task-1')).map(pr => pr.checks)).toEqual([ChecksState.PASSING, ChecksState.PASSING]);
        clock = 299_999;
        await prs.refresh();
        expect(fetchStatus).toHaveBeenCalledTimes(4);
        clock = 300_000;
        fetchChecks.mockResolvedValue(['success']);
        await prs.refresh();
        expect(fetchStatus).toHaveBeenCalledTimes(6);
    });

    it('reads several PR states at once', async () => {
        let inFlight = 0;
        let peak = 0;
        const fetchStatus = vi.fn(async (pr: { number: number; url: string }) => {
            inFlight++; peak = Math.max(peak, inFlight);
            await new Promise(resolve => setTimeout(resolve, 10));
            inFlight--;
            return { status: 'merged' as const, title: `PR ${pr.number}`, url: pr.url };
        });
        const prs = createChatPullRequests({ store, dataDir: '/tmp', fetchStatus, fetchChecks: vi.fn(), now: () => 0 });
        await prs.refresh();
        expect(fetchStatus).toHaveBeenCalledTimes(2);
        expect(peak).toBe(2);
    });
});

