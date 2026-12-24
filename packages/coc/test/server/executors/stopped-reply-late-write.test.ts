/**
 * A stopped turn's own final write can come late, after the next message
 * started a new turn of the same chat. It must find its own turn's reply
 * (stored by Stop), and must not touch the newer turn.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { SqliteProcessStore, type AIProcess, type ConversationTurn, type ProcessStore } from '@plusplusoneplusplus/forge';
import { BaseExecutor } from '../../../src/server/executors/base-executor';
import { stoppedReplies, type TurnRef } from '../../../src/server/executors/stopped-replies';

class TestExecutor extends BaseExecutor {
    seedBuffer(processId: string, content: string): void {
        this.getOrCreateStreamingState(processId).outputBuffer = content;
    }

    newTurn(processId: string, ref: TurnRef, partial: string): void {
        this.resetSessionStreamingState(processId);
        this.seedBuffer(processId, partial);
        stoppedReplies().begin(processId, ref, this.stoppedReplyWriter(processId));
    }

    /** The turn's own final write, as the executors make it. */
    appendFinal(processId: string, content: string, ref: TurnRef, updates?: Partial<AIProcess>) {
        return this.appendFinalConversationTurn(
            processId,
            (turnIndex) => ({ role: 'assistant' as const, content, timestamp: new Date(), turnIndex, timeline: [] }),
            { filterStreaming: true, ...(updates ? { additionalUpdates: () => updates } : {}) },
            ref,
        );
    }
}

const user = (content: string, turnIndex: number): ConversationTurn => ({ role: 'user', content, timestamp: new Date(), turnIndex, timeline: [] });

describe('a stopped turn whose final write comes late', () => {
    const PID = 'proc-late-write';
    let store: ProcessStore;
    let executor: TestExecutor;
    const turnA: TurnRef = { controller: new AbortController(), task: 'task-a' };
    const turnB: TurnRef = { controller: new AbortController(), task: 'task-b' };

    const stored = async () => (await store.getProcess(PID))!.conversationTurns!
        .map(({ role, content, interrupted }) => `${role}${interrupted ? '(stopped)' : ''}: ${content}`);

    beforeEach(async () => {
        store = new SqliteProcessStore({ dbPath: ':memory:' });
        executor = new TestExecutor(store);
        await store.addProcess({
            id: PID, status: 'running', startTime: new Date(), conversationTurns: [user('first', 0)],
        } as unknown as AIProcess);
        stoppedReplies().done(PID);
    });

    it('reuses its own reply and leaves the newer turn alone', async () => {
        executor.newTurn(PID, turnA, 'partial A');
        // Stop: the reply is stored now, while the turn's processes still end.
        await expect(stoppedReplies().store(PID)).resolves.toBe(true);

        // The cancelled executor's final write is held open ...
        let release!: () => void;
        const held = new Promise<void>(resolve => { release = resolve; });
        const lateA = held.then(() => executor.appendFinal(PID, 'late A', turnA));

        // ... while the next message arrives and starts a new turn.
        await store.appendConversationTurn(PID, index => user('second', index));
        executor.newTurn(PID, turnB, 'partial B');

        release();
        const late = await lateA;
        expect(late?.turn.content).toBe('partial A');
        expect(await stored()).toEqual(['user: first', 'assistant(stopped): partial A', 'user: second']);

        // The newer turn is untouched: it is still the chat's current turn, its own
        // reply is stored once, and Stop on it stores its reply once.
        expect(stoppedReplies().result(PID, turnB)).toBeUndefined();
        await expect(stoppedReplies().store(PID)).resolves.toBe(true);
        await executor.appendFinal(PID, 'late B', turnB);
        expect(await stored()).toEqual([
            'user: first', 'assistant(stopped): partial A', 'user: second', 'assistant(stopped): partial B',
        ]);
    });

    describe("the chat's own state, when the late write comes after a newer turn started", () => {
        const fromA = { status: 'cancelled', sdkSessionId: 'session-a', endTime: new Date(1), error: 'error-a' } as unknown as Partial<AIProcess>;
        const state = async () => {
            const { status, sdkSessionId, endTime, error } = (await store.getProcess(PID))!;
            return { status, sdkSessionId, endTime, error };
        };

        async function stopAThenStartB() {
            executor.newTurn(PID, turnA, 'partial A');
            await stoppedReplies().store(PID);
            await store.appendConversationTurn(PID, index => user('second', index));
            executor.newTurn(PID, turnB, 'B');
            await store.updateProcess(PID, { status: 'running', sdkSessionId: 'session-b' });
        }

        it('leaves B alone while B runs', async () => {
            await stopAThenStartB();
            await executor.appendFinal(PID, 'late A', turnA, fromA);
            expect(await state()).toMatchObject({ status: 'running', sdkSessionId: 'session-b' });
            expect((await state()).error).toBeUndefined();
            expect((await state()).endTime).toBeUndefined();
        });

        it('leaves B alone after B finished', async () => {
            await stopAThenStartB();
            const endTime = new Date(5);
            await executor.appendFinal(PID, 'reply B', turnB, { status: 'completed', endTime } as Partial<AIProcess>);
            await executor.appendFinal(PID, 'late A', turnA, fromA);
            expect(await state()).toMatchObject({ status: 'completed', sdkSessionId: 'session-b', endTime });
            expect((await state()).error).toBeUndefined();
        });

        it('still applies to the chat when no newer turn started', async () => {
            executor.newTurn(PID, turnA, 'partial A');
            await stoppedReplies().store(PID);
            await executor.appendFinal(PID, 'late A', turnA, fromA);
            expect(await state()).toMatchObject({ status: 'cancelled', sdkSessionId: 'session-a', error: 'error-a' });
        });
    });

    it('a newer turn finishing normally is not taken for the stopped one', async () => {
        executor.newTurn(PID, turnA, 'partial A');
        await stoppedReplies().store(PID);
        await store.appendConversationTurn(PID, index => user('second', index));
        executor.newTurn(PID, turnB, 'B');
        await executor.appendFinal(PID, 'reply B', turnB);
        await executor.appendFinal(PID, 'late A', turnA);
        expect(await stored()).toEqual([
            'user: first', 'assistant(stopped): partial A', 'user: second', 'assistant: reply B',
        ]);
    });

    it('stores nothing a second time when the turn stored its own reply first', async () => {
        executor.newTurn(PID, turnA, 'A');
        await executor.appendFinal(PID, 'reply A', turnA);
        await expect(stoppedReplies().store(PID)).resolves.toBe(false);
        expect(await stored()).toEqual(['user: first', 'assistant: reply A']);
    });
});
