/**
 * Commands a chat's agent left running after its turn ended (a detached
 * install, a dev server): shown as running, so the chat, the server and the
 * queue's running count say work is still running. coc-server follows and stops
 * them (`rust/server/src/running_work/tests.rs`).
 *
 * Regression: a chat showed "needs you" while its background uninstall ran;
 * an idle check saw nothing running and a restart killed the uninstall.
 */

import { describe, it, expect, vi } from 'vitest';
import { SqliteProcessStore, type AIProcess } from '@plusplusoneplusplus/forge';
import { formatResidualTasksStatus } from '@plusplusoneplusplus/coc-shared/coc';
import { backgroundCommandsTracker, BackgroundCommandsTracker, BackgroundTasksRegistry, isPidAlive } from '../../../src/server/streaming/background-tasks-registry';
import { cancelConversation } from '../../../src/server/processes/cancel-conversation';
import { clearStaleBackgroundCommandStatus } from '../../../src/server/processes/background-command-status';
import { BaseExecutor } from '../../../src/server/executors/base-executor';

function trackerWith(alive: Set<number>) {
    return new BackgroundCommandsTracker({ isAlive: pid => alive.has(pid), front: () => ({ call: vi.fn().mockResolvedValue(null) }) });
}

function chat(id: string, status: AIProcess['status'], extra: Record<string, unknown> = {}, workspaceId = 'ws-1'): AIProcess {
    return {
        id, type: 'clarification', promptPreview: 'p', fullPrompt: 'p', status, startTime: new Date(),
        metadata: { type: 'chat', workspaceId, ...extra },
    } as AIProcess;
}

const liveText = async (store: SqliteProcessStore, id: string) =>
    ((await store.getProcess(id))?.metadata as { liveStatus?: { text?: string } } | undefined)?.liveStatus?.text;

describe('isPidAlive', () => {
    it('is true for this process and false for a pid that cannot exist', () => {
        expect(isPidAlive(process.pid)).toBe(true);
        expect(isPidAlive(2 ** 22 + 12345)).toBe(false);
    });
});

describe('Stop after a detached command outlives its turn', () => {
    it('ends only this chat\'s commands and leaves both finished replies intact', async () => {
        const store = new SqliteProcessStore({ dbPath: ':memory:' });
        const stop = vi.spyOn(backgroundCommandsTracker, 'stop').mockResolvedValue(true);
        try {
            await store.addProcess(chat('detached-a', 'completed'));
            await store.addProcess(chat('detached-b', 'completed'));
            backgroundCommandsTracker.show('detached-a', [{ id: '0', description: 'same command', pid: 1 }]);
            backgroundCommandsTracker.show('detached-b', [{ id: '0', description: 'same command', pid: 2 }]);
            await expect(cancelConversation(store, undefined, 'detached-a', 'wrong-workspace')).rejects.toThrow('not found');
            expect(stop).not.toHaveBeenCalled();
            const result = await cancelConversation(store, undefined, 'detached-a', 'ws-1');
            expect(result).toMatchObject({ cancelled: true, backgroundTasksStopped: true, status: 'completed' });
            expect(stop.mock.calls).toEqual([['detached-a']]);
            expect((await store.getProcess('detached-a'))?.status).toBe('completed');
            expect((await store.getProcess('detached-b'))?.status).toBe('completed');
        } finally {
            stop.mockRestore();
            backgroundCommandsTracker.dispose();
        }
    });
});

describe('BaseExecutor background handler, after the turn', () => {
    class TestExecutor extends BaseExecutor {
        readonly idle: string[] = [];
        handler(processId: string) { return this.buildBackgroundTaskHandler(processId); }
        protected override onBackgroundAgentIdle(processId: string): void { this.idle.push(processId); }
    }

    it('records shells with a pid in the tracker and treats the report as no live turn state', () => {
        const store = { emitProcessEvent: vi.fn() } as never;
        const registry = new BackgroundTasksRegistry();
        const tracker = trackerWith(new Set([4242]));
        const executor = new TestExecutor(store, undefined, registry, tracker);
        executor.handler('p1')({
            backgroundAgents: [],
            backgroundShells: [{ id: 'sh1', description: 'Uninstall .NET', pid: 4242 }, { id: 'sh2', description: 'no pid' }],
            backgroundTotalActive: 2,
            backgroundWaitingForDrain: false,
            afterTurn: true,
        });
        expect(tracker.get('p1')).toEqual([{ id: 'sh1', description: 'Uninstall .NET', pid: 4242 }]);
        expect(registry.get('p1')).toBeUndefined();
        expect((store as { emitProcessEvent: ReturnType<typeof vi.fn> }).emitProcessEvent).not.toHaveBeenCalled();
        expect(executor.idle).toEqual([]);
    });
});

describe('background command status line', () => {
    const residual = formatResidualTasksStatus([{ description: 'Uninstall .NET' }]);

    it('at startup clears residual lines left on finished chats, and only those', async () => {
        const store = new SqliteProcessStore({ dbPath: ':memory:' });
        await store.addProcess(chat('stale', 'completed', { liveStatus: { text: residual, at: '2026-12-20T00:00:00Z' } }));
        await store.addProcess(chat('run', 'running', { liveStatus: { text: residual, at: '2026-12-20T00:00:00Z' } }));
        await store.addProcess(chat('intent', 'completed', { liveStatus: { text: 'Running tests', at: '2026-12-20T00:00:00Z' } }));
        expect(await clearStaleBackgroundCommandStatus(store)).toBe(1);
        expect(await liveText(store, 'stale')).toBeUndefined();
        expect(await liveText(store, 'run')).toBe(residual);
        expect(await liveText(store, 'intent')).toBe('Running tests');
    });
});
