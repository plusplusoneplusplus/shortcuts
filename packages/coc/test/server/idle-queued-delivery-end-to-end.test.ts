/**
 * A chat whose reply is finished while a background task still runs: the
 * real delivery service, the real turn executor and a mock SDK.
 *
 * - A message queued while the reply streamed is steered in once the agent
 *   goes idle, as a newly sent one would be.
 * - The stored streaming turn holds the whole reply by then, not its first
 *   flush, so a page that reads it after Stop does not lose text.
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';

vi.mock('fs', async (importOriginal) => {
    const actual = await importOriginal<typeof import('fs')>();
    return { ...actual, existsSync: vi.fn(actual.existsSync), readFileSync: vi.fn(actual.readFileSync), mkdirSync: vi.fn() };
});

import { applyTaskAmendment, type QueuedTask } from '@plusplusoneplusplus/forge';
import { getLogger } from '@plusplusoneplusplus/coc-core';
import { CLITaskExecutor } from '../../src/server/queue/queue-executor-bridge';
import { ProcessMessageDeliveryService, type FollowUpMessageInput } from '../../src/server/processes/process-message-delivery-service';
import type { QueueExecutorBridge } from '../../src/server/core/api-handler';
import { backgroundTasksRegistry } from '../../src/server/streaming/background-tasks-registry';
import { createMockSDKService } from '../helpers/mock-sdk-service';
import { createMockProcessStore, createProcessFixture } from '../helpers/mock-process-store';

const sdkMocks = createMockSDKService();

vi.mock('../../src/agents', async (importOriginal) => {
    const actual = await importOriginal<typeof import('../../src/agents')>();
    return { ...actual, sdkServiceRegistry: { getOrThrow: () => sdkMocks.service } };
});

vi.mock('../../src/ai-invoker', () => ({ createCLIAIInvoker: vi.fn().mockReturnValue(vi.fn()) }));

const input = (content: string, deliveryMode: 'immediate' | 'enqueue'): FollowUpMessageInput =>
    ({ content, displayContent: content, deliveryMode, pasteExternalized: false, provider: 'copilot' });
const shells = [{ id: 'sh1', description: 'sleep 60' }];
const tick = () => new Promise(resolve => setTimeout(resolve, 20));

describe('reply finished, background task still running', () => {
    let store: ReturnType<typeof createMockProcessStore>;
    let executor: CLITaskExecutor;
    const id = 'proc-idle';
    const task = { id: 'idle-task', type: 'chat', priority: 'normal', status: 'running', createdAt: Date.now(), processId: id,
        payload: { kind: 'chat', processId: id, prompt: 'first' }, config: {} } as unknown as QueuedTask;
    let options: any;
    let finish!: () => void;

    beforeEach(async () => {
        vi.clearAllMocks();
        sdkMocks.resetAll();
        sdkMocks.mockIsAvailable.mockResolvedValue({ available: true });
        store = createMockProcessStore();
        executor = new CLITaskExecutor(store, { aiService: sdkMocks.service });
        executor.setQueueManager({
            enqueue: vi.fn(), getTask: vi.fn(() => task), updateTask: vi.fn(), amendTask: applyTaskAmendment, reActivate: vi.fn(), returnToHistory: vi.fn(), markCompleted: vi.fn(),
            requeueFromHistory: vi.fn().mockReturnValue(true), getAll: vi.fn(() => []), getTasks: vi.fn(() => []), getHistory: vi.fn(() => []),
            on: vi.fn(), off: vi.fn(),
        } as any);
        await store.addProcess(createProcessFixture({ id, status: 'running', conversationTurns: [
            { role: 'user', content: 'first', timestamp: new Date(), turnIndex: 0, timeline: [] },
        ] }));
        const started = new Promise<void>(resolve => {
            sdkMocks.mockSendMessage.mockImplementation(async opts => {
                options = opts;
                opts.onSessionCreated!('idle-session');
                opts.onStreamingChunk!('The last');
                resolve();
                await new Promise<void>(done => { finish = done; });
                return { success: true, response: 'The last leaf fell.', sessionId: 'idle-session' };
            });
        });
        void executor.execute(task);
        await started;
    });

    it('steers a message queued during the reply into the turn when the agent goes idle', async () => {
        const service = new ProcessMessageDeliveryService({ store, bridge: {
            enqueue: vi.fn(), findTaskByProcessId: () => task,
            steerProcess: (pid, message, steeringId) => executor.steerProcess(pid, message, steeringId),
        } as unknown as QueueExecutorBridge });
        const queued = await service.deliver((await store.getProcess(id))!, input('and add a title', 'enqueue'));
        expect(queued.path).toBe('buffered');
        sdkMocks.mockSteerSession.mockResolvedValue(true);

        options.onBackgroundTasksChanged({ backgroundAgents: [], backgroundShells: shells, backgroundTotalActive: 1,
            backgroundWaitingForDrain: true, agentIdle: true });
        await tick();

        try {
            expect(sdkMocks.mockSteerSession).toHaveBeenCalledWith('idle-session', 'and add a title');
            expect((await store.getProcess(id))!.pendingMessages ?? []).toEqual([]);
        } finally {
            backgroundTasksRegistry.clear(id);
            finish();
        }
    });

    it('asks again when the first steer is refused and the agent is still idle', async () => {
        const service = new ProcessMessageDeliveryService({ store, bridge: {
            enqueue: vi.fn(), findTaskByProcessId: () => task,
            steerProcess: (pid, message, steeringId) => executor.steerProcess(pid, message, steeringId),
        } as unknown as QueueExecutorBridge });
        await service.deliver((await store.getProcess(id))!, input('and add a title', 'enqueue'));
        sdkMocks.mockSteerSession.mockResolvedValueOnce(false).mockResolvedValue(true);

        options.onBackgroundTasksChanged({ backgroundAgents: [], backgroundShells: shells, backgroundTotalActive: 1,
            backgroundWaitingForDrain: true, agentIdle: true });
        await new Promise(resolve => setTimeout(resolve, 700));

        try {
            expect(sdkMocks.mockSteerSession).toHaveBeenCalledTimes(2);
            expect((await store.getProcess(id))!.pendingMessages ?? []).toEqual([]);
        } finally {
            backgroundTasksRegistry.clear(id);
            finish();
        }
    });

    it('logs why an idle steer is refused and leaves the message queued', async () => {
        const logged = vi.spyOn(getLogger(), 'warn');
        const service = new ProcessMessageDeliveryService({ store, bridge: {
            enqueue: vi.fn(), findTaskByProcessId: () => task,
            steerProcess: (pid, message, steeringId) => executor.steerProcess(pid, message, steeringId),
        } as unknown as QueueExecutorBridge });
        await service.deliver((await store.getProcess(id))!, input('and add a title', 'enqueue'));
        sdkMocks.mockSteerSession.mockResolvedValue(false);

        options.onBackgroundTasksChanged({ backgroundAgents: [], backgroundShells: shells, backgroundTotalActive: 1,
            backgroundWaitingForDrain: true, agentIdle: true });
        await tick();

        try {
            expect(logged.mock.calls.map(call => String(call[1]))).toEqual(expect.arrayContaining([
                expect.stringMatching(/Idle steer refused for proc-idle .*the running turn did not accept the steer/),
            ]));
            expect((await store.getProcess(id))!.pendingMessages).toHaveLength(1);
        } finally {
            logged.mockRestore();
            backgroundTasksRegistry.clear(id);
            finish();
        }
    });

    it('warns once, without message text, when retries end with the queue unmoved and no refusal', async () => {
        const warned = vi.spyOn(getLogger(), 'warn');
        const service = new ProcessMessageDeliveryService({ store, bridge: {
            enqueue: vi.fn(), findTaskByProcessId: () => task,
            steerProcess: (pid, message, steeringId) => executor.steerProcess(pid, message, steeringId),
        } as unknown as QueueExecutorBridge });
        await service.deliver((await store.getProcess(id))!, input('secret words', 'enqueue'));
        // The walk sees an empty queue, the check after it sees the message.
        const original = (store.getProcess as any).getMockImplementation() as (pid: string) => Promise<any>;
        (store.getProcess as any).mockImplementation(async (pid: string) => {
            Error.stackTraceLimit = 50;
            const fromWalk = !!new Error().stack?.includes('steerPendingMessagesWhileIdle');
            const proc = await original(pid);
            return proc && fromWalk ? { ...proc, pendingMessages: [] } : proc;
        });

        options.onBackgroundTasksChanged({ backgroundAgents: [], backgroundShells: shells, backgroundTotalActive: 1,
            backgroundWaitingForDrain: true, agentIdle: true });
        await new Promise(resolve => setTimeout(resolve, 13_000));

        try {
            const lines = warned.mock.calls.map(call => String(call[1])).filter(line => line.includes('no refusal reported'));
            expect(lines).toHaveLength(1);
            expect(lines[0]).toMatch(/status=running, provider=copilot, hasSessionId=true, queued=1/);
            expect(warned.mock.calls.map(call => String(call[1])).join('\n')).not.toContain('secret words');
        } finally {
            warned.mockRestore();
            backgroundTasksRegistry.clear(id);
            finish();
        }
    }, 20_000);

    it('does not ask again once the turn has ended', async () => {
        const service = new ProcessMessageDeliveryService({ store, bridge: {
            enqueue: vi.fn(), findTaskByProcessId: () => task,
            steerProcess: (pid, message, steeringId) => executor.steerProcess(pid, message, steeringId),
        } as unknown as QueueExecutorBridge });
        await service.deliver((await store.getProcess(id))!, input('and add a title', 'enqueue'));
        sdkMocks.mockSteerSession.mockResolvedValue(false);
        const steered = vi.spyOn(executor, 'steerProcess');

        options.onBackgroundTasksChanged({ backgroundAgents: [], backgroundShells: shells, backgroundTotalActive: 1,
            backgroundWaitingForDrain: true, agentIdle: true });
        await tick();
        expect(steered).toHaveBeenCalledTimes(1);

        finish();
        await tick();
        // A next turn is running by the time the old timer fires.
        await store.updateProcess(id, { status: 'running' });
        // A message queued for the next turn must not be steered by the old timer.
        await store.appendPendingMessage(id, { id: 'later', content: 'for the next turn', createdAt: new Date().toISOString() } as any);
        // The registry still says idle, as it can when a next turn's tasks arrive.
        backgroundTasksRegistry.record(id, { backgroundAgents: [], backgroundShells: shells, backgroundTotalActive: 1,
            backgroundWaitingForDrain: true, agentIdle: true });
        sdkMocks.mockSteerSession.mockResolvedValue(true);
        await new Promise(resolve => setTimeout(resolve, 700));

        try {
            expect(steered).toHaveBeenCalledTimes(1);
        } finally {
            backgroundTasksRegistry.clear(id);
        }
    });

    it('has the whole reply in the stored streaming turn once the agent goes idle', async () => {
        options.onStreamingChunk(' leaf fell, and the lawn went gold.');
        options.onBackgroundTasksChanged({ backgroundAgents: [], backgroundShells: shells, backgroundTotalActive: 1,
            backgroundWaitingForDrain: true, agentIdle: true });
        await tick();

        try {
            const stored = (await store.getProcess(id))!.conversationTurns!.find(turn => turn.role === 'assistant');
            expect(stored?.content).toBe('The last leaf fell, and the lawn went gold.');
        } finally {
            backgroundTasksRegistry.clear(id);
            finish();
        }
    });
});
