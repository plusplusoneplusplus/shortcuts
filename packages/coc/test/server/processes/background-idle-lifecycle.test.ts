/**
 * A turn whose reply is done but whose background tasks still run:
 *  - queued messages are steered in at once (the agent is idle), in order,
 *    and what a steer cannot carry stays queued;
 *  - Stop hands queued text back instead of dropping it silently;
 *  - the chat's live status says "reply finished, still running" while it
 *    lasts and nothing stale is left behind.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { SqliteProcessStore, type AIProcess, type PendingMessage, type ProcessOutputEvent } from '@plusplusoneplusplus/forge';
import { formatResidualTasksStatus, isResidualTasksStatus } from '@plusplusoneplusplus/coc-shared/coc';
import { canSteerPendingMessage, steerPendingMessagesWhileIdle } from '../../../src/server/processes/idle-pending-delivery';
import { cancelConversation } from '../../../src/server/processes/cancel-conversation';
import { BaseExecutor } from '../../../src/server/executors/base-executor';
import { BackgroundTasksRegistry } from '../../../src/server/streaming/background-tasks-registry';
import type { QueueExecutorBridge } from '../../../src/server/queue/queue-executor-bridge';

function runningProcess(id: string, extra: Partial<AIProcess> = {}): AIProcess {
    return {
        id, type: 'clarification', promptPreview: 'p', fullPrompt: 'p', status: 'running', startTime: new Date(),
        metadata: { type: 'chat', workspaceId: 'ws-1' }, ...extra,
    } as AIProcess;
}

function pending(id: string, content: string, extra: Partial<PendingMessage> = {}): PendingMessage {
    return { id, content, createdAt: new Date().toISOString(), ...extra } as PendingMessage;
}

describe('canSteerPendingMessage', () => {
    it('accepts plain text and refuses what a steer would lose', () => {
        expect(canSteerPendingMessage(pending('a', 'go on'))).toBe(true);
        expect(canSteerPendingMessage(pending('a', '   '))).toBe(false);
        expect(canSteerPendingMessage(pending('a', 'x', { images: ['data:image/png;base64,AA=='] }))).toBe(false);
        expect(canSteerPendingMessage(pending('a', 'x', { skillNames: ['impl'] }))).toBe(false);
        expect(canSteerPendingMessage(pending('a', 'x', { resumeSessionId: 's' }))).toBe(false);
        expect(canSteerPendingMessage(pending('a', 'x', { queuePriority: 'high' }))).toBe(false);
        // A server-owned review uses its receipt as the message id: never steered.
        expect(canSteerPendingMessage(pending('r1', 'x', { relayRequestId: 'r1' }))).toBe(false);
        expect(canSteerPendingMessage(pending('a', 'x', { provider: 'codex' }), 'claude')).toBe(false);
        expect(canSteerPendingMessage(pending('a', 'x', { provider: 'claude' }), 'claude')).toBe(true);
    });
});

describe('steerPendingMessagesWhileIdle', () => {
    let store: SqliteProcessStore;
    beforeEach(() => { store = new SqliteProcessStore({ dbPath: ':memory:' }); });

    it('steers queued messages in order, records them as steered turns and emits steering events', async () => {
        await store.addProcess(runningProcess('p1'));
        await store.appendPendingMessage('p1', pending('m1', 'first'));
        await store.appendPendingMessage('p1', pending('m2', 'second'));
        const events: ProcessOutputEvent[] = [];
        store.onProcessOutput('p1', e => events.push(e));
        const steer = vi.fn().mockResolvedValue(true);

        const delivered = await steerPendingMessagesWhileIdle({ store, steer }, 'p1');

        expect(delivered).toBe(2);
        expect(steer.mock.calls).toEqual([['p1', 'first', 'm1'], ['p1', 'second', 'm2']]);
        const proc = await store.getProcess('p1');
        expect(proc?.pendingMessages ?? []).toEqual([]);
        expect(proc?.conversationTurns?.map(t => [t.content, t.steered, t.optimisticId])).toEqual([
            ['first', true, 'm1'], ['second', true, 'm2'],
        ]);
        expect(events.filter(e => e.type === 'message-steering').map(e => (e as { optimisticId?: string }).optimisticId)).toEqual(['m1', 'm2']);
    });

    it('stops at the first message a steer cannot carry, keeping queue order', async () => {
        await store.addProcess(runningProcess('p2'));
        await store.appendPendingMessage('p2', pending('m1', 'first'));
        await store.appendPendingMessage('p2', pending('m2', 'with image', { images: ['data:image/png;base64,AA=='] }));
        await store.appendPendingMessage('p2', pending('m3', 'third'));
        const steer = vi.fn().mockResolvedValue(true);

        expect(await steerPendingMessagesWhileIdle({ store, steer }, 'p2')).toBe(1);
        expect((await store.getProcess('p2'))?.pendingMessages?.map(m => m.id)).toEqual(['m2', 'm3']);
    });

    it('keeps the message queued when the turn refuses the steer', async () => {
        await store.addProcess(runningProcess('p3'));
        await store.appendPendingMessage('p3', pending('m1', 'first'));
        expect(await steerPendingMessagesWhileIdle({ store, steer: vi.fn().mockResolvedValue(false) }, 'p3')).toBe(0);
        expect((await store.getProcess('p3'))?.pendingMessages?.map(m => m.id)).toEqual(['m1']);
        expect((await store.getProcess('p3'))?.conversationTurns ?? []).toEqual([]);
    });

    it('does nothing for a chat that is no longer running', async () => {
        await store.addProcess(runningProcess('p4', { status: 'cancelled' }));
        await store.appendPendingMessage('p4', pending('m1', 'first'));
        const steer = vi.fn().mockResolvedValue(true);
        expect(await steerPendingMessagesWhileIdle({ store, steer }, 'p4')).toBe(0);
        expect(steer).not.toHaveBeenCalled();
    });
});

describe('Stop with queued messages', () => {
    it('returns the queued text (oldest first) instead of dropping it silently', async () => {
        const store = new SqliteProcessStore({ dbPath: ':memory:' });
        await store.addProcess(runningProcess('p5'));
        await store.appendPendingMessage('p5', pending('m1', 'raw one', { displayContent: 'please also fix the docs' }));
        await store.appendPendingMessage('p5', pending('m2', 'and run lint'));
        const bridge = {
            cancelProcess: vi.fn(async () => { await store.updateProcess('p5', { status: 'cancelled' }); }),
            getTask: vi.fn(() => undefined),
            findTaskByProcessId: vi.fn(() => undefined),
        } as unknown as QueueExecutorBridge;

        const result = await cancelConversation(store, bridge, 'p5');

        expect(result).toMatchObject({ cancelled: true, status: 'cancelled', restoredMessages: ['please also fix the docs', 'and run lint'] });
        expect((await store.getProcess('p5'))?.pendingMessages ?? []).toEqual([]);
    });
});

describe('residual background tasks status', () => {
    class TestExecutor extends BaseExecutor {
        readonly idle: string[] = [];
        handler(processId: string) { return this.buildBackgroundTaskHandler(processId); }
        clear(processId: string, force = false) { this.writeResidualLiveStatus(processId, undefined, force); }
        protected override onBackgroundAgentIdle(processId: string): void { this.idle.push(processId); }
    }
    const shells = [{ id: 's1', description: 'coc serve --port 4917' }];
    const liveText = async (store: SqliteProcessStore, id: string) =>
        ((await store.getProcess(id))?.metadata as { liveStatus?: { text?: string } } | undefined)?.liveStatus?.text;
    const settle = () => new Promise(resolve => setTimeout(resolve, 20));

    it('shows "reply finished · still running" while only tasks remain and restores nothing stale after', async () => {
        const store = new SqliteProcessStore({ dbPath: ':memory:' });
        await store.addProcess(runningProcess('p6'));
        const registry = new BackgroundTasksRegistry();
        const executor = new TestExecutor(store, undefined, registry);
        const events: ProcessOutputEvent[] = [];
        store.onProcessOutput('p6', e => events.push(e));
        const onTasks = executor.handler('p6');

        onTasks({ backgroundAgents: [], backgroundShells: shells, backgroundTotalActive: 1, backgroundWaitingForDrain: true, agentIdle: false });
        await settle();
        expect(await liveText(store, 'p6')).toBeUndefined();
        expect(executor.idle).toEqual([]);

        onTasks({ backgroundAgents: [], backgroundShells: shells, backgroundTotalActive: 1, backgroundWaitingForDrain: true, agentIdle: true });
        await settle();
        const text = await liveText(store, 'p6');
        expect(isResidualTasksStatus(text)).toBe(true);
        expect(text).toContain('coc serve --port 4917');
        expect(executor.idle).toEqual(['p6']);
        expect(events.at(-1)).toMatchObject({ type: 'background-tasks', backgroundAgentIdle: true });
        expect(registry.get('p6')?.agentIdle).toBe(true);

        // A steer reopens the turn: the agent is busy again.
        onTasks({ backgroundAgents: [], backgroundShells: shells, backgroundTotalActive: 1, backgroundWaitingForDrain: true, agentIdle: false });
        await settle();
        expect(await liveText(store, 'p6')).toBeUndefined();
    });

    it('a clear never removes a real intent line', async () => {
        const store = new SqliteProcessStore({ dbPath: ':memory:' });
        await store.addProcess(runningProcess('p7', { metadata: { type: 'chat', liveStatus: { text: 'Running tests', at: new Date().toISOString() } } as AIProcess['metadata'] }));
        const executor = new TestExecutor(store, undefined, new BackgroundTasksRegistry());
        executor.handler('p7')({ backgroundAgents: [], backgroundShells: shells, backgroundTotalActive: 1, backgroundWaitingForDrain: true, agentIdle: true });
        await settle();
        expect(isResidualTasksStatus(await liveText(store, 'p7'))).toBe(true);
        executor.clear('p7');
        await settle();
        expect(await liveText(store, 'p7')).toBeUndefined();
        // No residual line was set by this executor: a clear is a no-op.
        await store.updateProcess('p7', { metadata: { type: 'chat', liveStatus: { text: 'Running tests', at: new Date().toISOString() } } as AIProcess['metadata'] });
        executor.clear('p7');
        await settle();
        expect(await liveText(store, 'p7')).toBe('Running tests');
        // A forced clear (turn start) still keeps a real intent line.
        executor.clear('p7', true);
        await settle();
        expect(await liveText(store, 'p7')).toBe('Running tests');
    });

    it('a forced clear removes a residual line this executor never set (left by a restart)', async () => {
        const store = new SqliteProcessStore({ dbPath: ':memory:' });
        await store.addProcess(runningProcess('p8', { metadata: { type: 'chat', liveStatus: { text: formatResidualTasksStatus(shells), at: new Date().toISOString() } } as AIProcess['metadata'] }));
        const executor = new TestExecutor(store, undefined, new BackgroundTasksRegistry());
        executor.clear('p8');
        await settle();
        expect(isResidualTasksStatus(await liveText(store, 'p8'))).toBe(true);
        executor.clear('p8', true);
        await settle();
        expect(await liveText(store, 'p8')).toBeUndefined();
    });
});
