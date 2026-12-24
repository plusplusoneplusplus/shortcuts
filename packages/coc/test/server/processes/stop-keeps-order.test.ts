/**
 * What the user sends after Stop comes after the stopped reply: Stop waits for
 * a Node turn's reply to be stored. Stop stores it itself, before it answers;
 * if it cannot, the chat stays locked for the turn's own write, with no time limit.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SqliteProcessStore, type AIProcess } from '@plusplusoneplusplus/forge';
import { cancelConversation } from '../../../src/server/processes/cancel-conversation';
import { processOperationAdmission } from '../../../src/server/processes/process-operation-admission';
import { stoppedReplies } from '../../../src/server/executors/stopped-replies';
import type { QueueExecutorBridge } from '../../../src/server/queue/queue-executor-bridge';

const turn = (role: 'user' | 'assistant', content: string, turnIndex: number) => ({ role, content, timestamp: new Date(), turnIndex, timeline: [] });

const ctl = new AbortController();

describe('a message sent right after Stop', () => {
    let store: SqliteProcessStore;
    let bridge: QueueExecutorBridge;

    beforeEach(async () => {
        vi.useFakeTimers();
        store = new SqliteProcessStore({ dbPath: ':memory:' });
        await store.addProcess({
            id: 'p1', type: 'clarification', promptPreview: 'p', fullPrompt: 'p', status: 'running', startTime: new Date(),
            metadata: { type: 'chat', workspaceId: 'ws-1' }, conversationTurns: [turn('user', 'first', 0)],
        } as AIProcess);
        bridge = {
            cancelProcess: vi.fn(async () => undefined),
            getTask: vi.fn(() => undefined),
            findTaskByProcessId: vi.fn(() => undefined),
        } as unknown as QueueExecutorBridge;
        stoppedReplies().begin('p1', { controller: ctl });
    });

    afterEach(() => {
        stoppedReplies().done('p1');
        vi.useRealTimers();
    });

    /** What the delivery of a message does: it takes the chat's lock, then stores the message. */
    const send = (text: string) => processOperationAdmission.runExclusive('p1', async () => {
        await store.appendConversationTurn('p1', index => turn('user', text, index));
    });

    const roles = async () => (await store.getProcess('p1'))!.conversationTurns!.map(({ role, content }) => `${role}: ${content}`);

    it('comes after the reply, which Stop waits for', async () => {
        const stop = cancelConversation(store, bridge, 'p1');
        await vi.advanceTimersByTimeAsync(100);
        let answered = false;
        void stop.then(() => { answered = true; });
        await vi.advanceTimersByTimeAsync(100);
        expect(answered).toBe(false);

        await store.appendConversationTurn('p1', index => ({ ...turn('assistant', 'stopped', index), interrupted: true }));
        stoppedReplies().done('p1');
        await expect(stop).resolves.toMatchObject({ cancelled: true });
        await send('second');
        expect(await roles()).toEqual(['user: first', 'assistant: stopped', 'user: second']);
    });

    it('waits for a reply that is stored late, though Stop answers by then', async () => {
        const stop = cancelConversation(store, bridge, 'p1');
        await vi.advanceTimersByTimeAsync(5_000);
        await expect(stop).resolves.toMatchObject({ cancelled: true });

        const sent = send('second');
        await vi.advanceTimersByTimeAsync(20_000);
        expect(await roles()).toEqual(['user: first']);

        await store.appendConversationTurn('p1', index => ({ ...turn('assistant', 'stopped', index), interrupted: true }));
        stoppedReplies().done('p1');
        await sent;
        expect(await roles()).toEqual(['user: first', 'assistant: stopped', 'user: second']);
    });

    it('keeps waiting however long the reply takes', async () => {
        const stop = cancelConversation(store, bridge, 'p1');
        await vi.advanceTimersByTimeAsync(5_000);
        await stop;
        const sent = send('second');
        await vi.advanceTimersByTimeAsync(3_600_000);
        expect(await roles()).toEqual(['user: first']);
        await store.appendConversationTurn('p1', index => ({ ...turn('assistant', 'stopped', index), interrupted: true }));
        stoppedReplies().done('p1');
        await sent;
        expect(await roles()).toEqual(['user: first', 'assistant: stopped', 'user: second']);
    });

    it('also holds the chat when Stop itself fails', async () => {
        (bridge.cancelProcess as ReturnType<typeof vi.fn>).mockRejectedValue(new Error('boom'));
        const stop = cancelConversation(store, bridge, 'p1');
        const failed = expect(stop).rejects.toThrow('boom');
        await vi.advanceTimersByTimeAsync(5_000);
        await failed;
        const sent = send('second');
        await vi.advanceTimersByTimeAsync(600_000);
        expect(await roles()).toEqual(['user: first']);
        stoppedReplies().done('p1');
        await sent;
    });

    describe('when Stop stores the reply itself', () => {
        /** What a turn's writer does: store the stopped reply once, if the turn has not. */
        const writer = (text = 'stopped') => vi.fn(async (running: { isOpen(): boolean; record(r: never): void }) => {
            if (!running.isOpen()) return;
            const stored = await store.appendConversationTurn('p1', index => ({ ...turn('assistant', text, index), interrupted: true }));
            running.record(stored as never);
        });

        it('stores it before Stop answers, and the chat is free at once', async () => {
            const write = writer();
            stoppedReplies().begin('p1', { controller: ctl }, write);
            const stop = cancelConversation(store, bridge, 'p1');
            await vi.advanceTimersByTimeAsync(0);
            await expect(stop).resolves.toMatchObject({ cancelled: true });
            expect(await roles()).toEqual(['user: first', 'assistant: stopped']);
            await send('second');
            expect(await roles()).toEqual(['user: first', 'assistant: stopped', 'user: second']);
            expect(write).toHaveBeenCalledTimes(1);
            // The turn's own final write reuses it.
            expect(stoppedReplies().result('p1', { controller: ctl })).toBeDefined();
        });

        it('stores an empty reply too, and does not wait for slow processes', async () => {
            bridge.cancelProcess = vi.fn(() => new Promise<void>(resolve => { setTimeout(resolve, 20_000); }));
            stoppedReplies().begin('p1', { controller: ctl }, writer(''));
            const stop = cancelConversation(store, bridge, 'p1');
            await vi.advanceTimersByTimeAsync(0);
            expect(await roles()).toEqual(['user: first', 'assistant: ']);
            await vi.advanceTimersByTimeAsync(20_000);
            await expect(stop).resolves.toMatchObject({ cancelled: true });
        });

        it('tells the caller when the write fails, and keeps the chat locked until the turn stores its own reply', async () => {
            const log = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
            const write = vi.fn(async () => { throw new Error('disk full'); });
            stoppedReplies().begin('p1', { controller: ctl }, write);
            const stop = cancelConversation(store, bridge, 'p1');
            const failed = expect(stop).rejects.toMatchObject({ code: 'STOPPED_REPLY_NOT_STORED' });
            await vi.advanceTimersByTimeAsync(2_000);
            await failed;
            expect(write).toHaveBeenCalledTimes(3);
            log.mockRestore();

            const sent = send('second');
            await vi.advanceTimersByTimeAsync(600_000);
            expect(await roles()).toEqual(['user: first']);
            await store.appendConversationTurn('p1', index => ({ ...turn('assistant', 'stopped', index), interrupted: true }));
            stoppedReplies().done('p1');
            await sent;
            expect(await roles()).toEqual(['user: first', 'assistant: stopped', 'user: second']);
        });

        it('succeeds on a retry after a first write failed', async () => {
            const inner = writer();
            let calls = 0;
            stoppedReplies().begin('p1', { controller: ctl }, async running => {
                if (calls++ === 0) throw new Error('busy');
                await inner(running as never);
            });
            const stop = cancelConversation(store, bridge, 'p1');
            await vi.advanceTimersByTimeAsync(300);
            await expect(stop).resolves.toMatchObject({ cancelled: true });
            expect(await roles()).toEqual(['user: first', 'assistant: stopped']);
        });
    });

    it('does not wait when no turn of the chat runs', async () => {
        stoppedReplies().done('p1');
        const stop = cancelConversation(store, bridge, 'p1');
        await vi.advanceTimersByTimeAsync(0);
        await expect(stop).resolves.toMatchObject({ cancelled: true });
    });
});
