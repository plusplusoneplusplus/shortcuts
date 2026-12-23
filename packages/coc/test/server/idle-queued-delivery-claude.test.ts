/**
 * The real Claude service under the real turn executor: a message queued
 * while the reply streams is steered in once the reply ends and only a
 * background shell keeps the turn open.
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';

vi.mock('fs', async (importOriginal) => {
    const actual = await importOriginal<typeof import('fs')>();
    return { ...actual, existsSync: vi.fn(actual.existsSync), readFileSync: vi.fn(actual.readFileSync), mkdirSync: vi.fn() };
});

import { ClaudeSDKService } from '../../src/agents';
import { applyTaskAmendment, type QueuedTask } from '@plusplusoneplusplus/forge';
import { CLITaskExecutor } from '../../src/server/queue/queue-executor-bridge';
import { ProcessMessageDeliveryService } from '../../src/server/processes/process-message-delivery-service';
import type { QueueExecutorBridge } from '../../src/server/core/api-handler';
import { backgroundTasksRegistry } from '../../src/server/streaming/background-tasks-registry';
import { createMockProcessStore } from '../helpers/mock-process-store';

vi.mock('../../src/ai-invoker', () => ({ createCLIAIInvoker: vi.fn().mockReturnValue(vi.fn()) }));

const SESSION = 'claude-sess';
const text = (value: string, extra: object = {}) => ({ type: 'assistant', session_id: SESSION, message: { id: 'm1', content: [{ type: 'text', text: value }], ...extra } });
const bashInBackground = { type: 'assistant', session_id: SESSION, message: { id: 'm0', content: [{ type: 'tool_use', id: 'tool1', name: 'Bash', input: { command: 'sleep 75', run_in_background: true } }] } };
const toolResult = { type: 'user', session_id: SESSION, message: { content: [{ type: 'tool_result', tool_use_id: 'tool1', content: 'started' }] } };
const resultFrame = { type: 'result', subtype: 'success', session_id: SESSION };
const tick = (ms = 50) => new Promise(resolve => setTimeout(resolve, ms));

describe('Claude: reply finished, background shell still running', () => {
    const id = 'queue_claude-task';
    const task = { id: 'claude-task', type: 'chat', priority: 'normal', status: 'running', createdAt: Date.now(), processId: id,
        payload: { kind: 'chat', processId: id, prompt: 'first', provider: 'claude' }, config: {} } as unknown as QueuedTask;
    let store: ReturnType<typeof createMockProcessStore>;
    let executor: CLITaskExecutor;
    let service: ClaudeSDKService;
    let released!: () => void;
    let recordedInput: any[];
    let delivery: ProcessMessageDeliveryService;

    beforeEach(async () => {
        recordedInput = [];
        service = new ClaudeSDKService();
        const gate = new Promise<void>(resolve => { released = resolve; });
        let paused!: () => void;
        const reachedPause = new Promise<void>(resolve => { paused = resolve; });
        const queryFn = vi.fn((callOptions: { prompt: AsyncIterable<unknown> }) => {
            void (async () => { for await (const message of callOptions.prompt) recordedInput.push(message); })();
            return {
                [Symbol.asyncIterator]() {
                    return (async function* () {
                        yield { type: 'system', subtype: 'init', session_id: SESSION };
                        yield bashInBackground;
                        yield { type: 'system', subtype: 'task_started', task_id: 'bg1', task_type: 'local_bash', tool_use_id: 'tool1' };
                        yield toolResult;
                        yield text('The last');
                        paused();
                        await gate;
                        yield text(' leaf fell.', { stop_reason: 'end_turn' });
                        yield resultFrame;
                        await new Promise<void>(() => { /* the shell keeps the turn open */ });
                    })();
                },
                return: async (value?: unknown) => ({ done: true as const, value }),
            };
        });
        (service as any).queryFn = queryFn;
        (service as any).availabilityCache = { available: true };

        store = createMockProcessStore();
        executor = new CLITaskExecutor(store, { aiService: service as any });
        executor.setQueueManager({
            enqueue: vi.fn(), getTask: vi.fn(() => task), updateTask: vi.fn(), amendTask: applyTaskAmendment, reActivate: vi.fn(), returnToHistory: vi.fn(), markCompleted: vi.fn(),
            requeueFromHistory: vi.fn().mockReturnValue(true), getAll: vi.fn(() => []), getTasks: vi.fn(() => []), getHistory: vi.fn(() => []),
            on: vi.fn(), off: vi.fn(),
        } as any);
        await store.addProcess({ id, type: 'chat', promptPreview: 'first', fullPrompt: 'first', status: 'running', startTime: new Date(),
            conversationTurns: [{ role: 'user', content: 'first', timestamp: new Date(), turnIndex: 0, timeline: [] }],
            metadata: { type: 'chat', provider: 'claude' } } as any);
        delivery = new ProcessMessageDeliveryService({ store, bridge: {
            enqueue: vi.fn(), findTaskByProcessId: () => task,
            steerProcess: (pid, message, steeringId) => executor.steerProcess(pid, message, steeringId),
        } as unknown as QueueExecutorBridge });
        void executor.execute(task).catch(() => {});
        await reachedPause;
        await tick();
    });

    it('steers the queued message in when the reply ends', async () => {
        const queued = await delivery.deliver((await store.getProcess(id))!, {
            content: 'and add a title', displayContent: 'and add a title', deliveryMode: 'enqueue', pasteExternalized: false, provider: 'claude',
        });
        expect(queued.path).toBe('buffered');

        released();
        await tick(400);

        try {
            expect(recordedInput.map(message => message.message?.content)).toContain('and add a title');
            expect((await store.getProcess(id))!.pendingMessages ?? []).toEqual([]);
        } finally {
            backgroundTasksRegistry.clear(id);
            service.dispose();
        }
    });
});
