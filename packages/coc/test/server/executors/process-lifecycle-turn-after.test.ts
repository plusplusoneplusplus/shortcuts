/**
 * ProcessLifecycleRunner — what follows a turn coc-server ran, when coc-server
 * owns it (`COC_STORE_OWNER_TURN_AFTER=server`, `rust/server/src/turn_after.rs`):
 * Node leaves the compaction, the waiting messages, the plan file and the
 * cron or watch notices, the chat's title and binding the pull requests it
 * opened to coc-server, and does them itself otherwise.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type { QueuedTask } from '@plusplusoneplusplus/forge';
import { ProcessLifecycleRunner } from '../../../src/server/executors/process-lifecycle-runner';
import type { LifecycleRunnerOptions } from '../../../src/server/executors/process-lifecycle-runner';
import { serverTurns } from '../../../src/server/executors/server-turns';
import { createMockProcessStore } from '../helpers/mock-process-store';

const owners = vi.hoisted(() => ({ turnAfter: undefined as string | undefined }));

vi.mock('@plusplusoneplusplus/coc-native', async importOriginal => {
    const native = await importOriginal<typeof import('@plusplusoneplusplus/coc-native')>();
    return {
        ...native,
        storeOwner: (id: string) => (id === 'turn_after' ? owners.turnAfter : native.storeOwner(id as never)),
    };
});

vi.mock('../../../src/server/executors/image-store', async importOriginal => ({
    ...await importOriginal<typeof import('../../../src/server/executors/image-store')>(),
    saveImagesToTempFiles: vi.fn().mockReturnValue({ tempDir: undefined, attachments: [] }),
    rehydrateImagesIfNeeded: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('../../../src/server/processes/output-file-manager', () => ({
    OutputFileManager: { saveOutput: vi.fn().mockResolvedValue(undefined) },
}));

const binds = vi.hoisted(() => ({ bind: vi.fn() }));
vi.mock('../../../src/server/processes/bind-detected-pull-requests', () => ({
    bindDetectedPullRequestTargetsForProcess: binds.bind,
}));

const processId = 'queue_existing';

function followUp(): QueuedTask {
    return {
        id: 'follow-up', type: 'chat', displayName: 'test', priority: 1, addedAt: new Date(), config: {},
        payload: {
            kind: 'chat', processId, prompt: 'Follow-up', workspaceId: 'ws-abc',
            context: { source: 'trigger', triggerId: 'trigger', deliveryId: 'delivery', cronId: 'cron' },
        },
    } as unknown as QueuedTask;
}

describe('ProcessLifecycleRunner — what follows a turn coc-server ran', () => {
    let store: ReturnType<typeof createMockProcessStore>;
    let runner: ProcessLifecycleRunner;
    let onGenerateTitle: ReturnType<typeof vi.fn>;
    let hooks: Required<Pick<LifecycleRunnerOptions,
        'onResponseCompleted' | 'onDrainPendingMessages' | 'onTriggerActionComplete'>>;

    beforeEach(async () => {
        vi.clearAllMocks();
        store = createMockProcessStore();
        await store.addProcess({
            id: processId, type: 'chat', status: 'completed', startTime: new Date(), promptPreview: 'initial',
            metadata: { workspaceId: 'ws-abc' },
        });
        onGenerateTitle = vi.fn();
        runner = new ProcessLifecycleRunner(store as any, '/data-dir', onGenerateTitle);
        hooks = { onResponseCompleted: vi.fn(), onDrainPendingMessages: vi.fn(), onTriggerActionComplete: vi.fn() };
    });

    afterEach(() => {
        owners.turnAfter = undefined;
        vi.restoreAllMocks();
    });

    function run(status: 'completed' | 'failed') {
        return runner.run(followUp(), {
            cancelledTasks: new Set<string>(),
            executeFollowUpFn: async () => { await store.updateProcess(processId, { status, error: status === 'failed' ? 'boom' : undefined }); },
            executeByTypeFn: vi.fn(),
            getWorkingDirectoryFn: vi.fn().mockReturnValue('/tmp'),
            ...hooks,
        });
    }

    it.each([
        ['coc-server owns it and ran the turn', 'server', true, false],
        ['coc-server owns it but Node ran the turn', 'server', false, true],
        ['Node owns it', 'node', true, true],
        ['no owner is set', undefined, true, true],
    ] as const)('after a completed follow-up when %s', async (_, owner, ran, inNode) => {
        owners.turnAfter = owner;
        vi.spyOn(serverTurns(), 'hasRun').mockReturnValue(ran);
        const result = await run('completed');
        expect(result.success).toBe(true);
        const times = inNode ? 1 : 0;
        expect(hooks.onResponseCompleted).toHaveBeenCalledTimes(times);
        expect(hooks.onDrainPendingMessages).toHaveBeenCalledTimes(times);
        expect(hooks.onTriggerActionComplete).toHaveBeenCalledTimes(times);
        if (inNode) expect(hooks.onTriggerActionComplete).toHaveBeenCalledWith('trigger', true, 'delivery');
    });

    it('detects a plan in a reply Node stores after a server turn without token usage', async () => {
        owners.turnAfter = 'server';
        vi.spyOn(serverTurns(), 'hasRun').mockReturnValue(true);
        runner = new ProcessLifecycleRunner(store as any, undefined, onGenerateTitle);
        const task = {
            id: 'new-plan', type: 'chat', displayName: 'test', priority: 1, addedAt: new Date(), config: {},
            payload: { kind: 'chat', mode: 'ask', prompt: 'Make a plan', workspaceId: 'ws-abc' },
        } as unknown as QueuedTask;
        // A plain result means Node still stores the final reply (written=false).
        const result = await runner.run(task, {
            cancelledTasks: new Set<string>(),
            executeFollowUpFn: vi.fn(),
            executeByTypeFn: vi.fn().mockResolvedValue({
                response: 'Created the plan',
                timeline: [{
                    type: 'tool-complete', timestamp: new Date(),
                    toolCall: {
                        id: 'create-plan', name: 'create_file', status: 'completed', startTime: new Date(),
                        args: { path: '/repo/tasks/feature.plan.md' }, result: 'Created file',
                    },
                }],
            }),
            getWorkingDirectoryFn: vi.fn().mockReturnValue('/tmp'),
            ...hooks,
        });
        expect(result.success).toBe(true);
        const process = await store.getProcess('queue_new-plan');
        expect(process?.metadata?.planFilePath).toBe('/repo/tasks/feature.plan.md');
        expect(hooks.onResponseCompleted).toHaveBeenCalledOnce();
        expect(hooks.onDrainPendingMessages).toHaveBeenCalledOnce();
    });

    it.each([
        ['server', 0],
        ['node', 1],
    ] as const)('after a failed follow-up when %s owns it', async (owner, times) => {
        owners.turnAfter = owner;
        vi.spyOn(serverTurns(), 'hasRun').mockReturnValue(true);
        const result = await run('failed');
        expect(result).toMatchObject({ success: false, error: new Error('boom') });
        expect(hooks.onDrainPendingMessages).toHaveBeenCalledTimes(times);
        expect(hooks.onTriggerActionComplete).toHaveBeenCalledTimes(times);
        expect(hooks.onResponseCompleted).not.toHaveBeenCalled();
    });

    it.each([
        ['server', 0],
        ['node', 1],
    ] as const)('binds the pull requests the chat opened only in Node when %s owns what follows', async (owner, times) => {
        owners.turnAfter = owner;
        binds.bind.mockResolvedValue([]);
        vi.spyOn(serverTurns(), 'hasRun').mockReturnValue(true);
        // A follow-up asks coc-server's pull request watches, when it has them.
        const turnEnded = vi.fn().mockResolvedValue(undefined);
        const runtime = { getTriggerInfra: () => ({ frontWatches: { turnEnded } }) };
        runner = new ProcessLifecycleRunner(store as any, '/data-dir', onGenerateTitle, undefined, runtime as any);
        await run('completed');
        expect(turnEnded).toHaveBeenCalledTimes(times);
        // A new chat's turn binds them in Node, without those watches.
        runner = new ProcessLifecycleRunner(store as any, '/data-dir', onGenerateTitle);
        const task = {
            id: 'new-chat', type: 'chat', displayName: 'test', priority: 1, addedAt: new Date(), config: {},
            payload: { kind: 'chat', prompt: 'Open a PR', workspaceId: 'ws-abc' },
        } as unknown as QueuedTask;
        await runner.run(task, {
            cancelledTasks: new Set<string>(),
            executeFollowUpFn: vi.fn(),
            executeByTypeFn: vi.fn().mockResolvedValue({ response: 'Done' }),
            getWorkingDirectoryFn: vi.fn().mockReturnValue('/tmp'),
            ...hooks,
        });
        expect(binds.bind).toHaveBeenCalledTimes(times);
    });

    it.each([
        ['server', 0],
        ['node', 1],
    ] as const)('names a new chat whose turn failed only in Node when %s owns what follows', async (owner, times) => {
        owners.turnAfter = owner;
        vi.spyOn(serverTurns(), 'hasRun').mockReturnValue(true);
        const task = {
            id: 'new-chat', type: 'chat', displayName: 'test', priority: 1, addedAt: new Date(), config: {},
            payload: { kind: 'chat', prompt: 'Fix the build', workspaceId: 'ws-abc' },
        } as unknown as QueuedTask;
        const result = await runner.run(task, {
            cancelledTasks: new Set<string>(),
            executeFollowUpFn: vi.fn(),
            executeByTypeFn: vi.fn().mockRejectedValue(new Error('boom')),
            getWorkingDirectoryFn: vi.fn().mockReturnValue('/tmp'),
            ...hooks,
        });
        expect(result.success).toBe(false);
        await new Promise(resolve => setTimeout(resolve, 10));
        expect(onGenerateTitle).toHaveBeenCalledTimes(times);
    });
});
