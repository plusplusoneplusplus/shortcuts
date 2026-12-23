/**
 * `startSafePull` — the job around a native unattended pull, and the awaitable
 * result that repo-group Pull all depends on. Which repositories may be
 * pulled, and how a conflict is rolled back, is covered in coc-native.
 */

import { describe, it, expect, vi } from 'vitest';
import { GitOperationRunner } from '../../src/server/git/git-operation-runner';
import { startSafePull, type SafePullDeps } from '../../src/server/git/safe-pull';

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
        check: async () => undefined,
        pull: async () => ({ result: { outcome: 'success' }, job: { success: true } }),
        ...overrides,
    };
}

describe('startSafePull', () => {
    it('resolves the result of the pull and records its job', async () => {
        const { jobs, runner } = createRunner();
        const start = await startSafePull(deps({
            runner,
            pull: async () => ({ result: { outcome: 'failed-conflict', message: 'rolled back' }, job: { success: false, error: 'rolled back' } }),
        }));
        expect(start.jobId).toMatch(/^pull-/);
        await expect(start.result).resolves.toEqual({ outcome: 'failed-conflict', message: 'rolled back' });
        await expect.poll(() => jobs[0]).toMatchObject({ op: 'pull', status: 'failed', error: 'rolled back' });
    });

    it('returns a resolved skip without a job', async () => {
        const pull = vi.fn();
        const start = await startSafePull(deps({ pull, check: async () => ({ outcome: 'skipped-dirty', message: 'dirty' }) }));
        expect(start.jobId).toBeUndefined();
        await expect(start.result).resolves.toEqual({ outcome: 'skipped-dirty', message: 'dirty' });
        expect(pull).not.toHaveBeenCalled();
    });

    it('never rejects when the check throws', async () => {
        const start = await startSafePull(deps({ check: async () => { throw new Error('addon missing'); } }));
        await expect(start.result).resolves.toEqual({ outcome: 'failed', message: 'addon missing' });
    });
});
