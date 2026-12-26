/** What coc-server asks this server for a project's usage: its threads, other servers' answers and pull requests. */
import { describe, it, expect, vi } from 'vitest';
import { create } from '@bufbuild/protobuf';
import { timestampFromDate } from '@bufbuild/protobuf/wkt';
import { GetProjectUsageResponseSchema, PullRequestState } from '@plusplusoneplusplus/coc-api';
import { createProjectUsageOps, type ProjectUsage } from '../../src/server/workspaces/project-usage';
import { fromProjectUsageResponse } from '../../src/server/workspaces/project-usage-message';

describe('project usage', () => {
    it('asks each reachable server once for its threads, and names the others', async () => {
        const far = (serverId: string, processId: string | undefined, more = {}) => ({ serverId, processId, workspaceId: 'box', ...more });
        const answer = { threads: [] } as unknown as ProjectUsage;
        const remoteUsage = vi.fn(async (baseUrl: string) => {
            if (baseUrl === 'http://broken') {throw new Error('no answer');}
            return answer;
        });
        const threads = [
            far('up', 'r1', { serverLabel: 'Up', baseUrl: 'http://up' }), far('up', 'r2', { baseUrl: 'http://up' }), far('up', undefined),
            far('down', 'r3'), far('broken', 'r4', { serverLabel: 'Broken', baseUrl: 'http://broken' }),
        ];
        const ops = createProjectUsageOps({ localThreads: async () => [{ workspaceId: 'box', linkId: 'l' }], remoteThreads: async () => threads, remoteUsage });
        expect(await ops.threads('group-a', 7)).toEqual({
            local: [{ workspaceId: 'box', linkId: 'l' }],
            servers: [
                { label: 'Up', usage: answer, threads: threads.slice(0, 2) },
                { label: 'down', usage: undefined, threads: [threads[3]] },
                { label: 'Broken', usage: undefined, threads: [threads[4]] },
            ],
        });
        expect(remoteUsage.mock.calls).toEqual([['http://up', ['r1', 'r2'], 7], ['http://broken', ['r4'], 7]]);
        const failing = async () => { throw new Error('offline'); };
        expect(await createProjectUsageOps({ localThreads: failing, remoteThreads: failing }).threads('group-a', 0)).toEqual({ local: [], servers: [] });
    });

    it('waits for PR states only on the first read, then refreshes them in the background', async () => {
        let refreshes = 0;
        const forChat = (id: string) => id === 't1'
            ? [{ state: PullRequestState.MERGED, diffStats: { additions: 40, deletions: 5 } }, { state: PullRequestState.OPEN }] : [];
        const ops = createProjectUsageOps({
            // The second refresh never settles: the read must not wait for it.
            pullRequests: { forChat, refresh: () => { refreshes++; return refreshes === 1 ? Promise.resolve() : new Promise<void>(() => undefined); } },
        });
        const states = { t1: [{ merged: true, additions: 40, deletions: 5 }, { merged: false, additions: 0, deletions: 0 }], t2: [] };
        expect(await ops.pullRequests(['t1', 't2'])).toEqual(states);
        expect(await ops.pullRequests(['t1', 't2'])).toEqual(states);
        expect(refreshes).toBe(2);
    });

    it('reads another server\'s answer', () => {
        const tokens = { inputTokens: 90n, outputTokens: 10n, cacheReadTokens: 1n, cacheWriteTokens: 2n, totalTokens: 100n, turnCount: 3 };
        const read = { inputTokens: 90, outputTokens: 10, cacheReadTokens: 1, cacheWriteTokens: 2, totalTokens: 100, turnCount: 3 };
        const at = new Date('2026-12-14T07:00:00Z');
        const usage = fromProjectUsageResponse(create(GetProjectUsageResponseSchema, {
            total: { ...tokens, estimatedUsdCost: 0.5 }, models: [{ model: 'm', usage: tokens }], threadCount: 1, pullRequests: 2, mergedPullRequests: 1, linesAdded: 42, linesRemoved: 6,
            threads: [{ chatId: 't1', title: 'One', workspaceId: 'box', model: 'm', usage: tokens, pullRequests: 2, mergedPullRequests: 1, linesAdded: 42, linesRemoved: 6, artifacts: 2, startedAt: timestampFromDate(at) }],
        }));
        expect(usage).toMatchObject({
            total: { ...read, estimatedUsdCost: 0.5 }, models: [{ model: 'm', usage: read }], threadCount: 1, pullRequests: 2, mergedPullRequests: 1, linesAdded: 42, linesRemoved: 6,
            threads: [{ chatId: 't1', title: 'One', model: 'm', usage: read, mergedPullRequests: 1, linesAdded: 42, linesRemoved: 6, artifacts: 2, startedAt: at }],
        });
        expect(usage.threads[0]).not.toHaveProperty('linkId');
    });
});
