import { describe, expect, it } from 'vitest';
import type { QueuedTask } from '@plusplusoneplusplus/forge';
import { ProcessLifecycleRunner } from '../../src/server/executors/process-lifecycle-runner';
import { RESTART_INTERRUPTED_ERROR } from '../../src/server/processes/restart-intent';
import { createMockProcessStore } from './helpers/mock-process-store';

/**
 * A run that completes writes its final row in one update: the stored run
 * result (turn-only fields dropped) and, when the chat still carries the
 * restart error from an earlier interruption, a cleared error.
 */
describe('ProcessLifecycleRunner completion', () => {
    function chatTask(id: string): QueuedTask {
        return {
            id,
            repoId: 'ws-restart',
            type: 'chat',
            priority: 'normal',
            status: 'running',
            createdAt: Date.parse('2026-12-15T00:00:00.000Z'),
            payload: { kind: 'chat', mode: 'autopilot', prompt: 'Do the thing.', workspaceId: 'ws-restart' },
            config: {},
            displayName: 'Chat',
        };
    }

    async function run(id: string, errorDuringRun: string) {
        const store = createMockProcessStore();
        const runner = new ProcessLifecycleRunner(store, undefined, () => undefined, 'claude');
        await runner.run(chatTask(id), {
            cancelledTasks: new Set(),
            executeFollowUpFn: async () => undefined,
            executeByTypeFn: async () => {
                await store.updateProcess(`queue_${id}`, { error: errorDuringRun });
                return {
                    response: 'done.',
                    toolCalls: [{ id: 't1', name: 'bash', args: {}, result: 'ok' }],
                    timeline: [{ type: 'content', content: 'done.' }],
                    pendingSuggestions: ['next'],
                };
            },
            getWorkingDirectoryFn: () => undefined,
        });
        return store.getProcess(`queue_${id}`);
    }

    it('clears a stale restart error and stores the result without turn-only fields', async () => {
        const process = await run('restart-clear', `${RESTART_INTERRUPTED_ERROR} (Claude Code process exited with code 143)`);
        expect(process?.status).toBe('completed');
        expect(process?.error ?? undefined).toBeUndefined();
        const result = JSON.parse(process!.result!);
        expect(result.response).toBe('done.');
        expect(result).not.toHaveProperty('toolCalls');
        expect(result).not.toHaveProperty('timeline');
        expect(result).not.toHaveProperty('pendingSuggestions');
    });

    it('keeps any other error on completion', async () => {
        const process = await run('other-error', 'Claude Code process exited with code 1');
        expect(process?.status).toBe('completed');
        expect(process?.error).toBe('Claude Code process exited with code 1');
    });
});
