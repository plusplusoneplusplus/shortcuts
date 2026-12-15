/**
 * Stop while a chat's turn runs under another task id (a trigger, a cron
 * tick, a requeued follow-up), then send a message.
 *
 * Stop cancels the chat's own task id even when no such task is live. That
 * id is the one the next follow-up reuses, so a stale "cancelled" mark used
 * to drop the next message, or end it as `completed` with no reply.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { TaskQueueManager, type QueueExecutor } from '@plusplusoneplusplus/forge';
import { createQueueExecutorBridge, type QueueExecutorBridge } from '../../../src/server/queue/queue-executor-bridge';
import { createMockSDKService } from '../../helpers/mock-sdk-service';
import { createMockProcessStore, createCompletedProcessWithSession } from '../../helpers/mock-process-store';

const sdkMocks = createMockSDKService();

vi.mock('@plusplusoneplusplus/coc-agent-sdk', async (importOriginal) => {
    const actual = await importOriginal<typeof import('@plusplusoneplusplus/coc-agent-sdk')>();
    return {
        ...actual,
        sdkServiceRegistry: { getOrThrow: () => sdkMocks.service },
    };
});

vi.mock('../../../src/ai-invoker', () => ({
    createCLIAIInvoker: vi.fn().mockReturnValue(vi.fn()),
}));

const PROCESS_ID = 'queue_chat-1';
const CHAT_TASK_ID = 'chat-1';

describe('a message sent after Stop', () => {
    let store: ReturnType<typeof createMockProcessStore>;
    let queue: TaskQueueManager;
    let executor: QueueExecutor;
    let bridge: QueueExecutorBridge;

    beforeEach(async () => {
        sdkMocks.resetAll();
        sdkMocks.mockIsAvailable.mockResolvedValue({ available: true });
        sdkMocks.mockSendMessage.mockResolvedValue({ success: true, response: 'on it', sessionId: 'sess-1', toolCalls: [] });
        store = createMockProcessStore();
        await store.addProcess({ ...createCompletedProcessWithSession(PROCESS_ID, 'sess-1'), status: 'cancelled' });
        queue = new TaskQueueManager({ keepHistory: true });
        ({ executor, bridge } = createQueueExecutorBridge(queue, store, { aiService: sdkMocks.service, initialDelayMs: 0 }));
    });

    afterEach(() => {
        executor.dispose();
    });

    async function sendFollowUp(prompt: string): Promise<void> {
        await store.appendConversationTurn(PROCESS_ID, turnIndex => ({
            role: 'user', content: prompt, timestamp: new Date(), turnIndex, timeline: [],
        }), { additionalUpdates: { status: 'running' } });
        // Same id the POST /message route gives a follow-up on a stopped chat.
        queue.enqueue({
            id: CHAT_TASK_ID,
            processId: PROCESS_ID,
            type: 'chat',
            priority: 'normal',
            payload: { kind: 'chat', processId: PROCESS_ID, prompt },
            config: {},
            displayName: prompt,
        });
        await vi.waitFor(() => {
            expect(queue.getTask(CHAT_TASK_ID)?.status).toMatch(/completed|failed|cancelled/);
        });
    }

    it('delivers the first and the next message after a Stop that found no task of the chat', async () => {
        // The running turn belonged to another task id, so the chat's own id
        // is not a live task when Stop lands.
        await bridge.cancelProcess!(PROCESS_ID);

        await sendFollowUp('first message after Stop');
        expect(queue.getTask(CHAT_TASK_ID)?.status).toBe('completed');
        expect(sdkMocks.mockSendMessage).toHaveBeenCalledTimes(1);
        expect(sdkMocks.mockSendMessage.mock.calls[0][0].prompt).toContain('first message after Stop');

        await sendFollowUp('second message after Stop');
        expect(sdkMocks.mockSendMessage).toHaveBeenCalledTimes(2);
        expect(sdkMocks.mockSendMessage.mock.calls[1][0].prompt).toContain('second message after Stop');

        const turns = (await store.getProcess(PROCESS_ID))?.conversationTurns ?? [];
        expect(turns.slice(-4).map(turn => [turn.role, turn.content])).toEqual([
            ['user', 'first message after Stop'],
            ['assistant', 'on it'],
            ['user', 'second message after Stop'],
            ['assistant', 'on it'],
        ]);
    });

    it('delivers the next message after Stop cancelled a queued follow-up with the same id', async () => {
        queue.pause();
        queue.enqueue({
            id: CHAT_TASK_ID, processId: PROCESS_ID, type: 'chat', priority: 'normal',
            payload: { kind: 'chat', processId: PROCESS_ID, prompt: 'queued, then stopped' },
            config: {},
        });
        await bridge.cancelProcess!(PROCESS_ID);
        expect(queue.getTask(CHAT_TASK_ID)?.status).toBe('cancelled');
        queue.resume();

        await sendFollowUp('message after Stop');
        expect(queue.getTask(CHAT_TASK_ID)?.status).toBe('completed');
        expect(sdkMocks.mockSendMessage).toHaveBeenCalledTimes(1);
        expect(sdkMocks.mockSendMessage.mock.calls[0][0].prompt).toContain('message after Stop');
        expect((await store.getProcess(PROCESS_ID))?.conversationTurns?.at(-1))
            .toMatchObject({ role: 'assistant', content: 'on it' });
    });
});
