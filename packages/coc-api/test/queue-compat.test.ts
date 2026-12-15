import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
    ChatService, QueueScope, createCocClient, createCocTransport, createQueueFacade, chatIdOfQueueTask,
    queueItemFromRow, queueItemRow, queueStatsFromRest, queueStatsRest, queueTaskFromRow, queueTaskRow,
} from '../src';
import { startMockCocServer, type MockCocServer } from '../src/mock';

describe('queue row converters', () => {
    it('round-trips a task row through QueueTask', () => {
        const row = { id: 't1', processId: 'queue_t1', repoId: 'ws', type: 'chat', priority: 'high', status: 'queued', createdAt: 1_770_000_000_000,
            displayName: 'Do it', frozen: true, frozenUntil: 1_770_000_360_000, payload: { prompt: 'hi' }, config: {}, extra: undefined };
        const task = queueTaskFromRow(row, 2);
        expect(task).toMatchObject({ id: 't1', chatId: 'queue_t1', repoId: 'ws', priority: 'high', frozen: true, position: 2 });
        const back = queueTaskRow(task);
        expect(back).toEqual({ ...row, extra: undefined, frozenUntil: 1_770_000_360_000 });
        expect('extra' in back).toBe(false);
    });

    it('keeps pause markers apart from tasks', () => {
        const marker = { kind: 'pause-marker', id: 'm1', createdAt: 5, durationHours: 2, scope: 'autopilot' };
        const item = queueItemFromRow(marker, -1);
        expect(item.kind.case).toBe('pauseMarker');
        expect(item.kind.case === 'pauseMarker' && item.kind.value.scope).toBe(QueueScope.AUTOPILOT);
        expect(queueItemRow(item)).toEqual(marker);
    });

    it('round-trips stats, including the repo gate and pause times', () => {
        const stats = { queued: 1, running: 0, completed: 2, failed: 0, cancelled: 0, total: 3, isPaused: true, pausedUntil: 1_770_000_000_000,
            isDraining: false, isAutopilotPaused: false, pauseSource: 'manual', taskDelayMinutes: 15,
            repoGate: { chainId: 'c', implementTaskId: 'i', prNumber: 7 } };
        expect(queueStatsRest(queueStatsFromRest(stats))).toEqual(stats);
    });

    it('names a task chat by its queue id', () => {
        expect(chatIdOfQueueTask('abc')).toBe('queue_abc');
        expect(chatIdOfQueueTask('queue_abc')).toBe('queue_abc');
    });
});

describe('createQueueFacade (REST shapes over ChatService)', () => {
    let server: MockCocServer;
    beforeAll(async () => { server = await startMockCocServer({ port: 0, replyDelayMs: 0 }); });
    afterAll(async () => { await server.close(); });
    const facade = () => createQueueFacade(createCocClient(ChatService, createCocTransport({ baseUrl: server.url })));

    it('pauses, delays and resumes a repo queue', async () => {
        const q = facade();
        const paused = await q.pause({ repoId: 'repo-a' }, { durationHours: 1 });
        expect(paused).toMatchObject({ repoId: 'repo-a', paused: true, stats: { isPaused: true } });
        expect(paused.pausedUntil).toBeGreaterThan(Date.now());
        expect((await q.pauseAutopilot('repo-a')).stats).toMatchObject({ isAutopilotPaused: true });
        expect(await q.setTaskDelay({ scope: 'autopilot', delayMinutes: 30 }, 'repo-a')).toMatchObject({ scope: 'autopilot', taskDelayMinutes: 30, stats: { autopilotTaskDelayMinutes: 30 } });
        expect((await q.stats({ repoId: 'repo-a' })).stats).toMatchObject({ isPaused: true, isAutopilotPaused: true });
        expect((await q.resume({ repoId: 'repo-a' })).stats).toMatchObject({ isPaused: false });
        expect(await q.list({ repoId: 'repo-a' })).toMatchObject({ queued: [], running: [] });
    });

    it('rejects a bad pause and a bad delay scope before calling the server', async () => {
        await expect(facade().pause('repo-a', { durationHours: 30 })).rejects.toThrow(/durationHours/);
        await expect(facade().setTaskDelay({ scope: 'nope', delayMinutes: 1 })).rejects.toThrow(/scope/);
    });

    it('enqueues a task body as a chat and answers with the task row', async () => {
        const { task } = await facade().enqueue({ type: 'chat', displayName: 'Queued', payload: { kind: 'chat', prompt: 'Do it' } });
        expect(task).toMatchObject({ type: 'chat', displayName: 'Queued', payload: { prompt: 'Do it' } });
        expect(typeof task.id).toBe('string');
        await expect(facade().enqueue({ payload: {} })).rejects.toThrow(/type/);
    });

    it('answers an unknown task read as the task routes did', async () => {
        await expect(facade().getTask('no-such-task')).rejects.toThrow(/Task not found/);
        await expect(facade().images('no-such-task')).rejects.toThrow(/Task not found/);
        await expect(facade().resolvedPrompt('no-such-task')).rejects.toThrow(/Task not found/);
    });

    it('rejects a bad summarize request before calling the server', async () => {
        const q = facade();
        await expect(q.summarize({ processIds: undefined as never, workspaceId: 'ws' })).rejects.toThrow(/must be an array/);
        await expect(q.summarize({ processIds: [], workspaceId: 'ws' })).rejects.toThrow(/at least 1/);
        await expect(q.summarize({ processIds: [7 as never], workspaceId: 'ws' })).rejects.toThrow(/non-empty string/);
        await expect(q.summarize({ processIds: ['a'], workspaceId: undefined as never })).rejects.toThrow(/workspaceId/);
    });

    it('answers a pause marker insert with its id', async () => {
        const res = await facade().insertPauseMarker({ afterIndex: 0, repoId: 'repo-a', durationHours: 2 });
        expect(res).toMatchObject({ afterIndex: 0, durationHours: 2 });
        expect(res.markerId).toBeTruthy();
    });
});
