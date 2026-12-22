/**
 * `startSafePull` — the awaitable result and HEAD-moved reporting that
 * repo-group Pull all depends on. The pre-check/rollback rules themselves are
 * covered through `runAutoPullTick` in auto-pull-tick.test.ts.
 */

import { type RepoOperationType } from '@plusplusoneplusplus/coc-native';
import { describe, it, expect, vi } from 'vitest';
import type { GitChange } from '@plusplusoneplusplus/coc-native';
import { GitOperationRunner, type GitOperationOutcome } from '../../src/server/git/git-operation-runner';
import { SAFE_PULL_MESSAGES, startSafePull, type SafePullDeps } from '../../src/server/git/safe-pull';

function createRunner() {
    const jobs: Array<{ id: string; workspaceId: string; op: string; status: string }> = [];
    const gitOpsStore = {
        create: async (job: (typeof jobs)[number]) => { jobs.push({ ...job }); },
        update: async (_ws: string, id: string, patch: Record<string, unknown>) => {
            Object.assign(jobs.find(j => j.id === id) ?? {}, patch);
        },
        getRunning: async (ws: string, op: string) => jobs.filter(j => j.workspaceId === ws && j.op === op && j.status === 'running'),
    };
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    return { jobs, runner: new GitOperationRunner({ gitOpsStore: gitOpsStore as any, cache: { invalidateMutable: vi.fn() } }) };
}

function deps(overrides: Partial<SafePullDeps> = {}): SafePullDeps {
    return {
        workspaceId: 'ws',
        repoRoot: '/repo',
        runner: createRunner().runner,
        isPullRunning: async () => false,
        getChanges: async (): Promise<readonly GitChange[]> => [],
        getRepoOperation: async (): Promise<RepoOperationType> => 'none',
        abortRebase: async (): Promise<GitOperationOutcome> => ({ success: true }),
        pull: async (): Promise<GitOperationOutcome> => ({ success: true }),
        ...overrides,
    };
}

describe('startSafePull', () => {
    it('resolves result with updated=true when HEAD moved', async () => {
        const heads = ['aaa', 'bbb'];
        const start = await startSafePull(deps({ getHead: async () => heads.shift()! }));
        expect(start.jobId).toMatch(/^pull-/);
        await expect(start.result).resolves.toEqual({ outcome: 'success', updated: true });
    });

    it('resolves result with updated=false when HEAD did not move', async () => {
        const start = await startSafePull(deps({ getHead: async () => 'same' }));
        await expect(start.result).resolves.toEqual({ outcome: 'success', updated: false });
    });

    it('omits updated when HEAD cannot be read', async () => {
        const start = await startSafePull(deps({ getHead: async () => { throw new Error('no HEAD'); } }));
        await expect(start.result).resolves.toEqual({ outcome: 'success' });
    });

    it('returns a resolved skip without a job when the tree is dirty', async () => {
        const pull = vi.fn(async () => ({ success: true }));
        const start = await startSafePull(deps({
            pull,
            getChanges: async () => [{ stage: 'unstaged' } as GitChange],
        }));
        expect(start.jobId).toBeUndefined();
        await expect(start.result).resolves.toEqual({ outcome: 'skipped-dirty', message: SAFE_PULL_MESSAGES.dirty });
        expect(pull).not.toHaveBeenCalled();
    });

    it('aborts a conflicted rebase and resolves failed-conflict', async () => {
        const ops: RepoOperationType[] = ['none', 'rebase'];
        const abortRebase = vi.fn(async () => ({ success: true }));
        const start = await startSafePull(deps({
            pull: async () => ({ success: false, error: 'CONFLICT' }),
            getRepoOperation: async () => ops.shift() ?? 'none',
            abortRebase,
        }));
        await expect(start.result).resolves.toEqual({
            outcome: 'failed-conflict',
            message: SAFE_PULL_MESSAGES.conflictRolledBack,
        });
        expect(abortRebase).toHaveBeenCalledWith('/repo');
    });
});
