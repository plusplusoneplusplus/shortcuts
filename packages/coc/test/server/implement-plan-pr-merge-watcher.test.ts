import * as fs from 'fs';
import * as path from 'path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
    RepoQueueRegistry,
    TaskQueueManager,
} from '@plusplusoneplusplus/forge';
import {
    type ProviderPullRequestAutoMerge,
} from '@plusplusoneplusplus/coc-native';
import {
    IMPLEMENT_PLAN_PR_MERGE_POLL_INTERVAL_MS,
    describeBlockedState,
    ImplementPlanPrMergeWatcher,
    planPrChecks,
    type ImplementPlanPrMergeSnapshot,
} from '../../src/server/queue/implement-plan-pr-merge-watcher';
import type { QueueLink } from '../../src/server/queue/queue-link';
import { MultiRepoQueueRouter } from '../../src/server/queue/multi-repo-queue-router';
import { createMockProcessStore } from '../helpers/mock-process-store';

const ARMED_AUTO_MERGE: ProviderPullRequestAutoMerge = {
    enabled: true,
    state: 'armed',
    mergeMethod: 'squash',
};

function restoredSubmittedGate(): TaskQueueManager {
    const manager = new TaskQueueManager({ getTaskRepoId: task => task.repoId });
    manager.restoreRepoGate('repo-A', {
        chainId: 'chain-1',
        implementTaskId: 'implement-1',
        submissionStatus: 'submitted',
        prUrl: 'https://github.com/acme/repo/pull/123',
        prNumber: 123,
    });
    return manager;
}

function snapshot(status: ImplementPlanPrMergeSnapshot['prStatus']): ImplementPlanPrMergeSnapshot {
    return { prStatus: status, autoMerge: ARMED_AUTO_MERGE, checks: [] };
}

describe('ImplementPlanPrMergeWatcher', () => {
    afterEach(() => {
        vi.useRealTimers();
    });

    it('polls every 60 seconds and releases the matching gate after open, open, merged', async () => {
        vi.useFakeTimers();
        const manager = restoredSubmittedGate();
        const fetchStatus = vi.fn()
            .mockResolvedValueOnce(snapshot('open'))
            .mockResolvedValueOnce(snapshot('open'))
            .mockResolvedValueOnce(snapshot('merged'));
        const watcher = new ImplementPlanPrMergeWatcher(fetchStatus);

        watcher.sync('repo-A', manager);
        await vi.advanceTimersByTimeAsync(IMPLEMENT_PLAN_PR_MERGE_POLL_INTERVAL_MS * 3);

        expect(fetchStatus).toHaveBeenCalledTimes(3);
        expect(manager.getRepoGate('repo-A')).toBeUndefined();
        watcher.dispose();
    });

    it('records merged state on the target implementation process before release', async () => {
        vi.useFakeTimers();
        const manager = restoredSubmittedGate();
        manager.recordRepoGateCompletion('repo-A', 'chain-1', 'implement-1', {
            implementProcessId: 'queue_implement-1',
        });
        const processStore = createMockProcessStore({
            initialProcesses: [{
                id: 'queue_implement-1',
                type: 'chat',
                status: 'completed',
                startTime: new Date(),
                metadata: { type: 'chat' },
            } as any],
        });
        const watcher = new ImplementPlanPrMergeWatcher(
            vi.fn().mockResolvedValue(snapshot('merged')),
            IMPLEMENT_PLAN_PR_MERGE_POLL_INTERVAL_MS,
            processStore,
        );

        watcher.sync('repo-A', manager);
        await vi.advanceTimersByTimeAsync(IMPLEMENT_PLAN_PR_MERGE_POLL_INTERVAL_MS);

        expect(processStore.processes.get('queue_implement-1')?.metadata?.implementationPr).toEqual({
            chainId: 'chain-1',
            prUrl: 'https://github.com/acme/repo/pull/123',
            prNumber: 123,
            prState: 'merged',
        });
        expect(manager.getRepoGate('repo-A')).toBeUndefined();
        watcher.dispose();
    });

    it('keeps the gate and pauses the repo when the PR closes without merging', async () => {
        vi.useFakeTimers();
        const manager = restoredSubmittedGate();
        const watcher = new ImplementPlanPrMergeWatcher(
            vi.fn().mockResolvedValue(snapshot('closed')),
        );

        watcher.sync('repo-A', manager);
        await vi.advanceTimersByTimeAsync(IMPLEMENT_PLAN_PR_MERGE_POLL_INTERVAL_MS);

        expect(manager.getRepoGate('repo-A')?.chainId).toBe('chain-1');
        expect(manager.isRepoPaused('repo-A')).toBe(true);
        expect(manager.getPauseReason('repo-A')?.displayName).toContain('PR #123');
        expect(manager.getPauseReason('repo-A')?.displayName).toContain('closed without merging');
        watcher.dispose();
    });

    it('starts watching when a PR-submit result records submitted', async () => {
        vi.useFakeTimers();
        const fetchStatus = vi.fn().mockResolvedValue(snapshot('merged'));
        const registry = new RepoQueueRegistry();
        const router = new MultiRepoQueueRouter(registry, createMockProcessStore(), {
            autoStart: false,
            prMergeStatusFetcher: fetchStatus,
        });
        router.registerRepoId('repo-A', '/repo/demo');
        const manager = registry.getQueueForRepo('/repo/demo');
        manager.restoreRepoGate('repo-A', {
            chainId: 'chain-1',
            implementTaskId: 'implement-1',
            submissionStatus: 'pending',
        });

        manager.recordRepoGateSubmission('repo-A', 'chain-1', {
            submissionStatus: 'submitted',
            prUrl: 'https://github.com/acme/repo/pull/123',
            prNumber: 123,
        });
        await vi.advanceTimersByTimeAsync(IMPLEMENT_PLAN_PR_MERGE_POLL_INTERVAL_MS);

        expect(fetchStatus).toHaveBeenCalledOnce();
        expect(manager.getRepoGate('repo-A')).toBeUndefined();
        router.dispose();
    });

    it('reconstructs a persisted submitted watch after router restore', async () => {
        vi.useFakeTimers();
        const fetchStatus = vi.fn().mockResolvedValue(snapshot('merged'));
        const registry = new RepoQueueRegistry();
        const router = new MultiRepoQueueRouter(registry, createMockProcessStore(), {
            autoStart: false,
            prMergeStatusFetcher: fetchStatus,
        });
        router.registerRepoId('repo-A', '/repo/demo');
        const manager = registry.getQueueForRepo('/repo/demo');
        manager.restoreRepoGate('repo-A', {
            chainId: 'chain-1',
            implementTaskId: 'implement-1',
            submissionStatus: 'submitted',
            prUrl: 'https://github.com/acme/repo/pull/123',
            prNumber: 123,
        });

        router.restorePrMergeWatchers();
        await vi.advanceTimersByTimeAsync(IMPLEMENT_PLAN_PR_MERGE_POLL_INTERVAL_MS);

        expect(fetchStatus).toHaveBeenCalledOnce();
        expect(manager.getRepoGate('repo-A')).toBeUndefined();
        router.dispose();
    });

    it('leaves the pull requests to coc-server when that owns the queue', async () => {
        vi.useFakeTimers();
        const fetchStatus = vi.fn().mockResolvedValue(snapshot('merged'));
        const registry = new RepoQueueRegistry();
        const router = new MultiRepoQueueRouter(registry, createMockProcessStore(), {
            autoStart: false,
            prMergeStatusFetcher: fetchStatus,
            queueLink: {} as QueueLink,
        });
        router.registerRepoId('repo-A', '/repo/demo');
        registry.getQueueForRepo('/repo/demo').restoreRepoGate('repo-A', restoredSubmittedGate().getRepoGate('repo-A')!);

        router.restorePrMergeWatchers();
        await vi.advanceTimersByTimeAsync(IMPLEMENT_PLAN_PR_MERGE_POLL_INTERVAL_MS);

        expect(fetchStatus).not.toHaveBeenCalled();
    });

    it('looks at a pull request once for coc-server', async () => {
        const fetchStatus = vi.fn().mockResolvedValueOnce(snapshot('open')).mockRejectedValueOnce(new Error('Workspace repo-A not found'));
        const look = () => planPrChecks(fetchStatus, { workspaceId: 'repo-A', prNumber: 123 });
        expect(await look()).toEqual({ snapshot: snapshot('open') });
        expect(await look()).toEqual({ error: 'Workspace repo-A not found' });
        expect(fetchStatus).toHaveBeenLastCalledWith({ workspaceId: 'repo-A', prNumber: 123 });
        expect(await planPrChecks(fetchStatus, { workspaceId: 'repo-A' })).toBeUndefined();
    });

    it('says why a pull request is held as coc-server does', () => {
        const file = path.resolve(__dirname, '../../../coc-native/rust/server/tests/fixtures/plan-pr-states.json');
        const cases = JSON.parse(fs.readFileSync(file, 'utf8')) as { snapshot: ImplementPlanPrMergeSnapshot; blocked: string | null }[];
        for (const { snapshot, blocked } of cases) {
            expect(describeBlockedState(snapshot) ?? null, JSON.stringify(snapshot)).toBe(blocked);
        }
    });

    it('keeps polling without a timeout while auto-merge remains armed', async () => {
        vi.useFakeTimers();
        const manager = restoredSubmittedGate();
        const fetchStatus = vi.fn().mockResolvedValue(snapshot('open'));
        const watcher = new ImplementPlanPrMergeWatcher(fetchStatus);

        watcher.sync('repo-A', manager);
        await vi.advanceTimersByTimeAsync(IMPLEMENT_PLAN_PR_MERGE_POLL_INTERVAL_MS * 10);

        expect(fetchStatus).toHaveBeenCalledTimes(10);
        expect(manager.getRepoGate('repo-A')?.chainId).toBe('chain-1');
        watcher.dispose();
    });
});
