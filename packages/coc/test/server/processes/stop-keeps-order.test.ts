/**
 * What the user sends after Stop comes after the stopped reply: Stop waits for
 * a Node turn's reply to be stored, and the chat stays locked for it, with no
 * time limit, when that takes longer than Stop waits.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SqliteProcessStore, type AIProcess } from '@plusplusoneplusplus/forge';
import { cancelConversation } from '../../../src/server/processes/cancel-conversation';
import { processOperationAdmission } from '../../../src/server/processes/process-operation-admission';
import { stoppedReplies } from '../../../src/server/executors/stopped-replies';
import type { QueueExecutorBridge } from '../../../src/server/queue/queue-executor-bridge';

const turn = (role: 'user' | 'assistant', content: string, turnIndex: number) => ({ role, content, timestamp: new Date(), turnIndex, timeline: [] });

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
        stoppedReplies().begin('p1');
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

    it('does not wait when no turn of the chat runs', async () => {
        stoppedReplies().done('p1');
        const stop = cancelConversation(store, bridge, 'p1');
        await vi.advanceTimersByTimeAsync(0);
        await expect(stop).resolves.toMatchObject({ cancelled: true });
    });
});
