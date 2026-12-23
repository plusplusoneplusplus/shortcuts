/**
 * A message queued behind a turn that keeps working (an autonomous "keep
 * going" turn can run for hours) must not wait for that turn to end: once it
 * has waited past the bridge's threshold it is steered in, like a message sent
 * with "steer". A turn that ends first still gets the message as its next turn,
 * and what a steer cannot carry stays queued.
 *
 * Real delivery service and turn executor, mock SDK, shortened thresholds.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

vi.mock('fs', async (importOriginal) => {
    const actual = await importOriginal<typeof import('fs')>();
    return { ...actual, existsSync: vi.fn(actual.existsSync), readFileSync: vi.fn(actual.readFileSync), mkdirSync: vi.fn() };
});

import { applyTaskAmendment, type QueuedTask } from '@plusplusoneplusplus/forge';
import { CLITaskExecutor } from '../../src/server/queue/queue-executor-bridge';
import { ProcessMessageDeliveryService, type FollowUpMessageInput } from '../../src/server/processes/process-message-delivery-service';
import type { QueueExecutorBridge } from '../../src/server/core/api-handler';
import { createMockSDKService } from '../helpers/mock-sdk-service';
import { createMockProcessStore, createProcessFixture } from '../helpers/mock-process-store';

const sdkMocks = createMockSDKService();

vi.mock('../../src/agents', async (importOriginal) => {
    const actual = await importOriginal<typeof import('../../src/agents')>();
    return { ...actual, sdkServiceRegistry: { getOrThrow: () => sdkMocks.service } };
});

vi.mock('../../src/ai-invoker', () => ({ createCLIAIInvoker: vi.fn().mockReturnValue(vi.fn()) }));

const enqueue = (content: string, extra: Partial<FollowUpMessageInput> = {}): FollowUpMessageInput =>
    ({ content, displayContent: content, deliveryMode: 'enqueue', pasteExternalized: false, provider: 'copilot', ...extra });
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

describe('message queued behind a long-running turn', () => {
    const id = 'proc-long';
    const task = { id: 'long-task', type: 'chat', priority: 'normal', status: 'running', createdAt: Date.now(), processId: id,
        payload: { kind: 'chat', processId: id, prompt: 'keep going slice by slice' }, config: {} } as unknown as QueuedTask;
    let store: ReturnType<typeof createMockProcessStore>;
    let executor: CLITaskExecutor;
    let service: ProcessMessageDeliveryService;
    let finish!: () => void;
    let running: Promise<unknown>;

    const start = async (queuedMessageSteer: { afterMs: number; checkEveryMs: number }) => {
        executor = new CLITaskExecutor(store, { aiService: sdkMocks.service, queuedMessageSteer });
        executor.setQueueManager({
            enqueue: vi.fn(), getTask: vi.fn(() => task), updateTask: vi.fn(), amendTask: applyTaskAmendment, reActivate: vi.fn(), returnToHistory: vi.fn(), markCompleted: vi.fn(),
            requeueFromHistory: vi.fn().mockReturnValue(true), getAll: vi.fn(() => []), getTasks: vi.fn(() => []), getHistory: vi.fn(() => []),
            on: vi.fn(), off: vi.fn(),
        } as any);
        service = new ProcessMessageDeliveryService({ store, bridge: {
            enqueue: vi.fn(), findTaskByProcessId: () => task,
            steerProcess: (pid, message, steeringId) => executor.steerProcess(pid, message, steeringId),
        } as unknown as QueueExecutorBridge });
        const started = new Promise<void>(resolve => {
            sdkMocks.mockSendMessage.mockImplementation(async opts => {
                opts.onSessionCreated!('long-session');
                // The agent keeps streaming work: it never goes idle.
                opts.onStreamingChunk!('Slice 1 PR opened; starting slice 2');
                resolve();
                await new Promise<void>(done => { finish = done; });
                return { success: true, response: 'Slice 2 PR opened.', sessionId: 'long-session' };
            });
        });
        running = executor.execute(task);
        await started;
    };

    beforeEach(async () => {
        vi.clearAllMocks();
        sdkMocks.resetAll();
        sdkMocks.mockIsAvailable.mockResolvedValue({ available: true });
        store = createMockProcessStore();
        await store.addProcess(createProcessFixture({ id, status: 'running', conversationTurns: [
            { role: 'user', content: 'keep going slice by slice', timestamp: new Date(), turnIndex: 0, timeline: [] },
        ] }));
    });

    afterEach(async () => {
        finish?.();
        await running?.catch(() => {});
    });

    it('steers the queued message in once it has waited past the threshold', async () => {
        await start({ afterMs: 60, checkEveryMs: 20 });
        sdkMocks.mockSteerSession.mockResolvedValue(true);
        const queued = await service.deliver((await store.getProcess(id))!, enqueue('stop stacking slices on this PR'));
        expect(queued.path).toBe('buffered');

        // Not yet: a short wait keeps queue semantics.
        await sleep(20);
        expect(sdkMocks.mockSteerSession).not.toHaveBeenCalled();

        await sleep(150);
        expect(sdkMocks.mockSteerSession).toHaveBeenCalledWith('long-session', 'stop stacking slices on this PR');
        const proc = (await store.getProcess(id))!;
        expect(proc.pendingMessages ?? []).toEqual([]);
        const turn = proc.conversationTurns!.find(t => t.role === 'user' && t.content === 'stop stacking slices on this PR');
        expect(turn).toMatchObject({ steered: true, optimisticId: queued.pendingMessageId });
    });

    it('leaves the message queued for the next turn when the turn ends before the threshold', async () => {
        await start({ afterMs: 60_000, checkEveryMs: 20 });
        sdkMocks.mockSteerSession.mockResolvedValue(true);
        await service.deliver((await store.getProcess(id))!, enqueue('then add tests'));

        await sleep(80);
        finish();
        await running;
        await sleep(40);

        expect(sdkMocks.mockSteerSession).not.toHaveBeenCalled();
        expect((await store.getProcess(id))!.conversationTurns!.some(t => t.steered)).toBe(false);
    });

    it('keeps a message a steer cannot carry queued, however long it waits', async () => {
        await start({ afterMs: 20, checkEveryMs: 10 });
        sdkMocks.mockSteerSession.mockResolvedValue(true);
        await service.deliver((await store.getProcess(id))!, enqueue('look at this', { images: ['data:image/png;base64,AA=='] }));

        await sleep(120);

        expect(sdkMocks.mockSteerSession).not.toHaveBeenCalled();
        expect((await store.getProcess(id))!.pendingMessages).toHaveLength(1);
    });

    it('asks again when the provider refuses the steer, and delivers once it accepts', async () => {
        await start({ afterMs: 20, checkEveryMs: 10 });
        sdkMocks.mockSteerSession.mockResolvedValueOnce(false).mockResolvedValue(true);
        await service.deliver((await store.getProcess(id))!, enqueue('stop'));

        await sleep(200);

        expect(sdkMocks.mockSteerSession).toHaveBeenCalledTimes(2);
        expect((await store.getProcess(id))!.pendingMessages ?? []).toEqual([]);
    });

    it('stops checking once the turn has ended', async () => {
        await start({ afterMs: 20, checkEveryMs: 10 });
        finish();
        await running;
        const steer = vi.spyOn(executor, 'steerProcess');
        // A message queued after the turn ended belongs to the normal drain.
        await store.appendPendingMessage(id, { id: 'late', content: 'for the next turn', createdAt: new Date(0).toISOString() } as any);

        await sleep(80);

        expect(steer).not.toHaveBeenCalled();
        expect((await store.getProcess(id))!.pendingMessages?.map(m => m.id)).toEqual(['late']);
    });
});
