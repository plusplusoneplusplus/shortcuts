/**
 * ProcessLifecycleRunner — cron-tick completion wiring.
 *
 * Regression tests for the bug where cron-originated follow-ups completed
 * through the queue but never invoked `CronTimers.onTickComplete()`,
 * leaving crons "stranded" (active but with stale tickCount/lastTickAt/
 * nextTickAt and no re-armed timer).
 *
 * Covers the wiring contract that the queue-executor-bridge implements:
 *   - on follow-up success → onCronTickComplete(cronId, true)
 *   - on follow-up failure → onCronTickComplete(cronId, false)
 *   - non-cron follow-ups (manual, wakeup, normal chat) → not invoked
 *   - errors from the callback do not mask the follow-up's outcome
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type { QueuedTask } from '@plusplusoneplusplus/forge';
import { ProcessLifecycleRunner } from '../../../src/server/executors/process-lifecycle-runner';
import type { LifecycleRunnerOptions } from '../../../src/server/executors/process-lifecycle-runner';
import { createMockProcessStore } from '../helpers/mock-process-store';

// ============================================================================
// Mocks
// ============================================================================

vi.mock('../../../src/server/executors/image-store', () => ({
    saveImagesToTempFiles: vi.fn().mockReturnValue({ tempDir: undefined, attachments: [] }),
    cleanupTempDir: vi.fn(),
    rehydrateImagesIfNeeded: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('../../../src/server/processes/output-file-manager', () => ({
    OutputFileManager: { saveOutput: vi.fn().mockResolvedValue(undefined) },
}));

// ============================================================================
// Helpers
// ============================================================================

function makeFollowUpTask(context: Record<string, unknown> | undefined): QueuedTask {
    return {
        id: 'task-1',
        type: 'chat',
        displayName: 'test',
        priority: 1,
        addedAt: new Date(),
        config: { model: undefined },
        payload: {
            kind: 'chat',
            prompt: 'Check status',
            processId: 'queue_proc_abc',
            mode: 'autopilot',
            ...(context !== undefined ? { context } : {}),
        } as any,
    } as QueuedTask;
}

function makeOpts(overrides: Partial<LifecycleRunnerOptions> = {}): LifecycleRunnerOptions {
    return {
        cancelledTasks: new Set<string>(),
        executeFollowUpFn: vi.fn().mockResolvedValue(undefined),
        executeByTypeFn: vi.fn().mockResolvedValue({ response: 'done' }),
        getWorkingDirectoryFn: vi.fn().mockReturnValue('/tmp'),
        ...overrides,
    };
}

// ============================================================================
// Wiring tests: onCronTickComplete invocation
// ============================================================================

describe('ProcessLifecycleRunner — onCronTickComplete wiring', () => {
    let store: ReturnType<typeof createMockProcessStore>;
    let runner: ProcessLifecycleRunner;

    beforeEach(() => {
        vi.clearAllMocks();
        store = createMockProcessStore();
        runner = new ProcessLifecycleRunner(store as any, '/data-dir', vi.fn());
    });

    it('invokes onCronTickComplete(cronId, true) after a successful cron follow-up', async () => {
        const onCronTickComplete = vi.fn().mockResolvedValue(undefined);
        const opts = makeOpts({ onCronTickComplete });
        const task = makeFollowUpTask({ source: 'cron', cronId: 'cron_abc' });

        const result = await runner.run(task, opts);

        expect(result.success).toBe(true);
        expect(onCronTickComplete).toHaveBeenCalledOnce();
        expect(onCronTickComplete).toHaveBeenCalledWith('cron_abc', true);
    });

    it('invokes onCronTickComplete(cronId, false) after a failed cron follow-up', async () => {
        const onCronTickComplete = vi.fn().mockResolvedValue(undefined);
        const executeFollowUpFn = vi.fn().mockRejectedValue(new Error('boom'));
        const opts = makeOpts({ onCronTickComplete, executeFollowUpFn });
        const task = makeFollowUpTask({ source: 'cron', cronId: 'cron_abc' });

        const result = await runner.run(task, opts);

        expect(result.success).toBe(false);
        expect(onCronTickComplete).toHaveBeenCalledOnce();
        expect(onCronTickComplete).toHaveBeenCalledWith('cron_abc', false);
    });

    it('does not invoke onCronTickComplete for wakeup follow-ups', async () => {
        const onCronTickComplete = vi.fn().mockResolvedValue(undefined);
        const opts = makeOpts({ onCronTickComplete });
        const task = makeFollowUpTask({ source: 'wakeup', wakeupId: 'wakeup_1' });

        await runner.run(task, opts);

        expect(onCronTickComplete).not.toHaveBeenCalled();
    });

    it('does not invoke onCronTickComplete for normal follow-ups (no source in context)', async () => {
        const onCronTickComplete = vi.fn().mockResolvedValue(undefined);
        const opts = makeOpts({ onCronTickComplete });
        const task = makeFollowUpTask({ skills: ['impl'] });

        await runner.run(task, opts);

        expect(onCronTickComplete).not.toHaveBeenCalled();
    });

    it('does not invoke onCronTickComplete when source is cron but cronId is missing', async () => {
        const onCronTickComplete = vi.fn().mockResolvedValue(undefined);
        const opts = makeOpts({ onCronTickComplete });
        const task = makeFollowUpTask({ source: 'cron' });

        await runner.run(task, opts);

        expect(onCronTickComplete).not.toHaveBeenCalled();
    });

    it('still returns success=true when onCronTickComplete throws after a successful follow-up', async () => {
        const onCronTickComplete = vi.fn().mockRejectedValue(new Error('bookkeeping failure'));
        const opts = makeOpts({ onCronTickComplete });
        const task = makeFollowUpTask({ source: 'cron', cronId: 'cron_abc' });

        const result = await runner.run(task, opts);

        // Bookkeeping errors must not mask the actual follow-up outcome.
        expect(result.success).toBe(true);
        expect(onCronTickComplete).toHaveBeenCalledWith('cron_abc', true);
    });

    it('preserves drain-pending-messages call before onCronTickComplete', async () => {
        const order: string[] = [];
        const onDrainPendingMessages = vi.fn(async () => { order.push('drain'); });
        const onCronTickComplete = vi.fn(async () => { order.push('cron-complete'); });
        const opts = makeOpts({ onDrainPendingMessages, onCronTickComplete });
        const task = makeFollowUpTask({ source: 'cron', cronId: 'cron_abc' });

        await runner.run(task, opts);

        expect(order).toEqual(['drain', 'cron-complete']);
    });
});
