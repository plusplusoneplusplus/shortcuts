import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
    ChatService, QueueScope, createCocClient, createCocTransport, chatIdOfQueueTask,
    queueItemFromRow, queueItemRow, queueStatsFromRest, queueStatsRest, queueTaskFromRow, queueTaskRow,
} from '../src';
import { startMockCocServer, type MockCocServer } from '../src/mock';
import { timestampFromMs } from '@bufbuild/protobuf/wkt';
import { Code } from '@connectrpc/connect';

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

describe('mock server queue RPCs', () => {
    let server: MockCocServer;
    beforeAll(async () => { server = await startMockCocServer({ port: 0, replyDelayMs: 0 }); });
    afterAll(async () => { await server.close(); });
    const rpc = () => createCocClient(ChatService, createCocTransport({ baseUrl: server.url }));

    it('pauses, delays and resumes a repo queue', async () => {
        const chat = rpc();
        const until = timestampFromMs(Date.now() + 3_600_000);
        const paused = await chat.updateQueue({ repoId: 'repo-a', controls: { paused: true, pausedUntil: until }, updateMask: { paths: ['paused'] } });
        expect(queueStatsRest(paused.queue?.stats)).toMatchObject({ isPaused: true });
        await chat.updateQueue({ repoId: 'repo-a', controls: { autopilotPaused: true }, updateMask: { paths: ['autopilot_paused'] } });
        const delayed = await chat.updateQueue({ repoId: 'repo-a', controls: { autopilotTaskDelayMinutes: 30 }, updateMask: { paths: ['autopilot_task_delay_minutes'] } });
        expect(queueStatsRest(delayed.queue?.stats)).toMatchObject({ autopilotTaskDelayMinutes: 30 });
        const stats = (await chat.getQueue({ repoId: 'repo-a', statsOnly: true })).queue?.stats;
        expect(queueStatsRest(stats)).toMatchObject({ isPaused: true, isAutopilotPaused: true });
        const resumed = await chat.updateQueue({ repoId: 'repo-a', controls: { paused: false }, updateMask: { paths: ['paused'] } });
        expect(queueStatsRest(resumed.queue?.stats)).toMatchObject({ isPaused: false });
        const queue = (await chat.getQueue({ repoId: 'repo-a' })).queue;
        expect(queue?.queued).toEqual([]);
        expect(queue?.running).toEqual([]);
    });

    it('enqueues a task body as a chat whose queue task carries it', async () => {
        const created = (await rpc().createChat({ task: { type: 'chat', displayName: 'Queued', payload: { kind: 'chat', prompt: 'Do it' } } })).chat;
        expect(created?.queue && queueTaskRow(created.queue)).toMatchObject({ type: 'chat', displayName: 'Queued', payload: { prompt: 'Do it' } });
        await expect(rpc().createChat({ task: { payload: {} } })).rejects.toThrow(/type/);
    });

    it('answers an unknown task read with NotFound', async () => {
        await expect(rpc().getChat({ id: chatIdOfQueueTask('no-such-task'), includeQueueTask: true })).rejects.toMatchObject({ code: Code.NotFound });
    });

    it('answers a pause marker insert with its id', async () => {
        const res = await rpc().updateQueue({ repoId: 'repo-a', addPauseMarker: { afterIndex: 0, durationHours: 2 } });
        expect(res.pauseMarkerId).toBeTruthy();
    });
});
