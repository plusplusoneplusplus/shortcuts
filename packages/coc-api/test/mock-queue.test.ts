import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ChatService, createCocClient, createCocTransport, chatIdOfQueueTask, scopeName, scopeOf, taskIdOfChat, QueueScope } from '../src';
import { startMockCocServer, type MockCocServer } from '../src/mock';
import { timestampFromMs } from '@bufbuild/protobuf/wkt';
import { Code } from '@connectrpc/connect';

describe('queue ids', () => {
    it('names a task chat by its queue id and back', () => {
        expect(chatIdOfQueueTask('abc')).toBe('queue_abc');
        expect(chatIdOfQueueTask('queue_abc')).toBe('queue_abc');
        expect(taskIdOfChat('queue_abc')).toBe('abc');
        expect(taskIdOfChat('plain')).toBe('plain');
    });

    it('maps queue scope names to the enum and back', () => {
        expect(scopeOf('autopilot')).toBe(QueueScope.AUTOPILOT);
        expect(scopeOf('all')).toBe(QueueScope.ALL);
        expect(scopeOf('x')).toBe(QueueScope.UNSPECIFIED);
        expect(scopeName(QueueScope.AUTOPILOT)).toBe('autopilot');
        expect(scopeName(QueueScope.UNSPECIFIED)).toBeUndefined();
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
        expect(paused.queue?.stats).toMatchObject({ paused: true });
        await chat.updateQueue({ repoId: 'repo-a', controls: { autopilotPaused: true }, updateMask: { paths: ['autopilot_paused'] } });
        const delayed = await chat.updateQueue({ repoId: 'repo-a', controls: { autopilotTaskDelayMinutes: 30 }, updateMask: { paths: ['autopilot_task_delay_minutes'] } });
        expect(delayed.queue?.stats).toMatchObject({ autopilotTaskDelayMinutes: 30 });
        const stats = (await chat.getQueue({ repoId: 'repo-a', statsOnly: true })).queue?.stats;
        expect(stats).toMatchObject({ paused: true, autopilotPaused: true });
        const resumed = await chat.updateQueue({ repoId: 'repo-a', controls: { paused: false }, updateMask: { paths: ['paused'] } });
        expect(resumed.queue?.stats).toMatchObject({ paused: false });
        const queue = (await chat.getQueue({ repoId: 'repo-a' })).queue;
        expect(queue?.queued).toEqual([]);
        expect(queue?.running).toEqual([]);
    });

    it('enqueues a task body as a chat whose queue task carries it', async () => {
        const created = (await rpc().createChat({ task: { type: 'chat', displayName: 'Queued', payload: { kind: 'chat', prompt: 'Do it' } } })).chat;
        expect(created?.queue).toMatchObject({ type: 'chat', displayName: 'Queued' });
        expect(created?.queue?.details).toMatchObject({ payload: { prompt: 'Do it' } });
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
