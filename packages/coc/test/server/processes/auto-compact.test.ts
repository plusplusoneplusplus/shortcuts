import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { CompactUnsupportedError } from '@plusplusoneplusplus/coc-agent-sdk';
import { getLogger } from '@plusplusoneplusplus/coc-core';
import { TaskQueueManager, type AIProcess, type QueuedTask } from '@plusplusoneplusplus/forge';
import { CLITaskExecutor } from '../../../src/server/queue/queue-executor-bridge';
import { cancelQueuedCompaction, compactProcess } from '../../../src/server/processes/compact-process';
import {
    autoCompactCancelledMetadata, ensureOrchestratorAutoCompact, maybeAutoCompactAfterResponse, nativeCompactionOptions, readNativeCompactionSettings,
    parseAutoCompactSettings, readAutoCompact, readOrchestratorAutoCompactTokens, resumeAutoCompact, saveAutoCompactSettings, settleAutoCompaction,
} from '../../../src/server/processes/auto-compact';
import { ProcessMessageDeliveryService } from '../../../src/server/processes/process-message-delivery-service';
import { createMockProcessStore } from '../helpers/mock-process-store';
import { createMockSDKService } from '../../helpers/mock-sdk-service';

const sdk = createMockSDKService();
const compactSession = vi.fn();
vi.mock('@plusplusoneplusplus/coc-agent-sdk', async importOriginal => ({
    ...await importOriginal<typeof import('@plusplusoneplusplus/coc-agent-sdk')>(),
    sdkServiceRegistry: { getOrThrow: () => ({ ...sdk.service, compactSession }) },
}));

const LIMIT = 1000;

describe('Chat auto-compact lifecycle', () => {
    let store: ReturnType<typeof createMockProcessStore>;
    let queue: TaskQueueManager;
    let executor: CLITaskExecutor;
    let proc: AIProcess;
    let nextUsage: { currentTokens?: number; tokenLimit?: number };
    let bridge: any;

    beforeEach(async () => {
        compactSession.mockReset().mockResolvedValue({ success: true, messagesRemoved: 4, tokensRemoved: 600 });
        store = createMockProcessStore();
        queue = new TaskQueueManager({ keepHistory: true });
        executor = new CLITaskExecutor(store as any, { aiService: sdk.service });
        executor.setQueueManager(queue);
        nextUsage = { currentTokens: 900, tokenLimit: LIMIT };
        proc = {
            id: 'queue_sentinel', type: 'chat', status: 'completed', startTime: new Date(), promptPreview: 'watch',
            sdkSessionId: 'session-1', workingDirectory: process.cwd(), conversationTurns: [],
            metadata: { type: 'chat', workspaceId: 'ws-a', provider: 'codex', mode: 'sentinel' },
        };
        await store.addProcess(proc);
        bridge = {
            enqueue: vi.fn(async input => queue.enqueue(input)),
            getTask: (id: string) => queue.getTask(id),
            findTaskByProcessId: (id: string) => queue.getAll().find(task => task.processId === id && ['queued', 'running'].includes(task.status)),
            findCompactionTask: (id: string) => queue.getAll().find(task => task.processId === id && task.payload.kind === 'compact' && ['queued', 'running'].includes(task.status)),
            cancelQueuedTask: (id: string) => queue.getTask(id)?.status === 'queued' && queue.cancelTask(id),
        };
        // A response: persist the assistant turn and usage, then run the real post-response hook.
        vi.spyOn((executor as any).executors.runner, 'run').mockImplementation(async (_task: unknown, opts: any) => {
            await store.appendConversationTurn(proc.id, index => ({ role: 'assistant', content: 'reply', timestamp: new Date(),
                turnIndex: index, timeline: [] }), { additionalUpdates: { status: 'completed', ...nextUsage } });
            await opts.onResponseCompleted?.(proc.id);
            return { success: true, durationMs: 0 };
        });
        afterEach(() => vi.restoreAllMocks());
    });

    const current = async () => (await store.getProcess(proc.id))!;
    const autoState = async () => readAutoCompact((await current()).metadata);
    const enable = (thresholdTokens = 800) => saveAutoCompactSettings(store as any, proc.id, 'ws-a', { enabled: true, thresholdTokens });

    async function run(task: QueuedTask) {
        queue.markStarted(task.id);
        const result = await executor.execute(task);
        if (result.success) queue.markCompleted(task.id, result.result);
        else queue.markFailed(task.id, result.error!);
        return result;
    }

    /** Execute one chat turn through the executor so the real hook runs. */
    async function respond(usage: { currentTokens?: number; tokenLimit?: number } = nextUsage) {
        nextUsage = usage;
        const id = queue.enqueue({ processId: proc.id, type: 'chat', priority: 'normal', payload: { kind: 'chat', processId: proc.id, prompt: 'go' }, config: {} });
        await run(queue.getTask(id)!);
    }

    const compactTasks = () => queue.getAll().filter(task => task.payload.kind === 'compact');
    const queuedCompact = () => queue.getQueued().find(task => task.payload.kind === 'compact');

    it('stays off by default and when only enabling', async () => {
        await respond();
        expect(compactTasks()).toHaveLength(0);
        await enable();
        expect(compactTasks()).toHaveLength(0);
        expect(await autoState()).toMatchObject({ enabled: true, thresholdTokens: 800, consecutiveFailures: 0 });
    });

    it.each(['ask', 'autopilot', 'ralph'])('stays off by default and then compacts an ordinary %s chat on first and follow-up responses', async mode => {
        await store.updateProcess(proc.id, { metadata: { ...proc.metadata!, mode } });
        await respond({ currentTokens: 900, tokenLimit: LIMIT });
        expect(compactTasks()).toHaveLength(0);
        expect(await autoState()).toBeUndefined();

        await enable(800);
        // Exactly at the threshold does not fire; one token above does.
        await respond({ currentTokens: 800, tokenLimit: LIMIT });
        expect(compactTasks()).toHaveLength(0);
        await respond({ currentTokens: 801, tokenLimit: LIMIT });
        const task = queuedCompact()!;
        expect(task.payload).toMatchObject({ kind: 'compact', trigger: 'auto', processId: proc.id, workspaceId: 'ws-a' });
        // Ordinary chats keep provider-default compaction instructions.
        expect(task.payload.customInstructions).toBeUndefined();
        await run(task);
        expect(compactSession).toHaveBeenCalledWith('session-1', undefined);
        expect(await autoState()).toMatchObject({ consecutiveFailures: 0, lastResult: { outcome: 'succeeded', turnIndex: 2 } });

        // A later follow-up response is evaluated again with the same saved setting.
        await respond({ currentTokens: 950, tokenLimit: LIMIT });
        expect(compactTasks()).toHaveLength(2);
    });

    it('stores exact non-round integer thresholds and fires only above them', async () => {
        await store.updateProcess(proc.id, { metadata: { ...proc.metadata!, mode: 'ask' } });
        await enable(123_457);
        expect(await autoState()).toMatchObject({ thresholdTokens: 123_457 });
        await respond({ currentTokens: 123_457, tokenLimit: 200_000 });
        expect(compactTasks()).toHaveLength(0);
        await respond({ currentTokens: 123_458, tokenLimit: 200_000 });
        expect(compactTasks()).toHaveLength(1);
    });

    it('skips unknown usage, independently of model limits', async () => {
        await enable();
        await respond({});
        expect(await maybeAutoCompactAfterResponse(store as any, bridge, proc.id)).toEqual({ action: 'skipped', reason: 'unknown-usage' });
        await respond({ currentTokens: 700, tokenLimit: 2000 });
        expect(compactTasks()).toHaveLength(0);
        await respond({ currentTokens: 700, tokenLimit: 800 });
        expect(compactTasks()).toHaveLength(0);
        await respond({ currentTokens: 900, tokenLimit: undefined });
        expect(compactTasks()).toHaveLength(1);

        expect(await maybeAutoCompactAfterResponse(store as any, bridge, 'missing')).toEqual({ action: 'skipped', reason: 'not-found' });
    });

    it.each([undefined, 0, -1, NaN, Infinity, 100, 100000])('queues known usage with any model limit (%s)', async tokenLimit => {
        await enable();
        await respond({ currentTokens: 801, tokenLimit });
        expect(compactTasks()).toHaveLength(1);
        expect(compactSession).not.toHaveBeenCalled();
    });

    it.each([undefined, NaN, Infinity, -1])('does not compact unknown or invalid usage (%s)', async currentTokens => {
        await enable();
        await respond({ currentTokens, tokenLimit: LIMIT });
        expect(compactTasks()).toHaveLength(0);
        expect(await maybeAutoCompactAfterResponse(store as any, bridge, proc.id))
            .toEqual({ action: 'skipped', reason: 'unknown-usage' });
    });

    it('never checks an in-progress assistant response', async () => {
        await enable();
        await store.appendConversationTurn(proc.id, turnIndex => ({
            role: 'assistant', content: 'partial', timestamp: new Date(), turnIndex, timeline: [], streaming: true,
        }), { additionalUpdates: { currentTokens: 950, tokenLimit: LIMIT } });
        expect(await maybeAutoCompactAfterResponse(store as any, bridge, proc.id))
            .toEqual({ action: 'skipped', reason: 'no-response' });
        expect(bridge.enqueue).not.toHaveBeenCalled();
        expect((await autoState())?.lastEvaluatedTurnIndex).toBeUndefined();
    });

    it.each([false, true])('fails closed for persisted percentage settings (enabled=%s) until explicit reconfiguration', async enabled => {
        const warn = vi.spyOn(getLogger(), 'warn').mockImplementation(() => {});
        const unsupported = { enabled, thresholdPercent: 80, taskId: 'obsolete', consecutiveFailures: 2 };
        await store.updateProcess(proc.id, { metadata: { ...(await current()).metadata!, autoCompact: unsupported } });
        expect(await autoState()).toBeUndefined();
        await respond();
        expect(compactTasks()).toHaveLength(0);
        expect(await maybeAutoCompactAfterResponse(store as any, bridge, proc.id))
            .toMatchObject({ action: 'failed', error: expect.stringContaining('Unsupported auto-compact settings') });
        expect(warn).toHaveBeenCalledWith(expect.any(String), expect.stringContaining('Unsupported auto-compact settings'));
        await expect(resumeAutoCompact(store as any, proc.id, 'ws-a'))
            .rejects.toMatchObject({ statusCode: 409, code: 'AUTO_COMPACT_UNSUPPORTED_STATE' });
        expect((await current()).metadata?.autoCompact).toEqual(unsupported);
        expect(await autoState()).toBeUndefined();

        await saveAutoCompactSettings(store as any, proc.id, 'ws-a', { enabled: false, thresholdTokens: 800 });
        expect(await autoState()).toEqual({ enabled: false, thresholdTokens: 800, consecutiveFailures: 0, updatedAt: expect.any(String) });
        expect(compactTasks()).toHaveLength(0);
        await respond();
        expect(compactTasks()).toHaveLength(0);
        await enable();
        expect(compactTasks()).toHaveLength(0);
        await respond();
        expect(compactTasks()).toHaveLength(1);
    });

    it.each([0, NaN, Infinity, 1.5, Number.MAX_SAFE_INTEGER + 1])('fails closed for invalid persisted token threshold (%s)', async thresholdTokens => {
        await store.updateProcess(proc.id, { metadata: { ...(await current()).metadata!, autoCompact: { enabled: true, thresholdTokens } } });
        await respond();
        expect(await autoState()).toBeUndefined();
        expect(compactTasks()).toHaveLength(0);
    });

    it('surfaces a failed response-claim write without admitting compaction', async () => {
        await enable();
        await respond({ currentTokens: 700 });
        await store.updateProcess(proc.id, { currentTokens: 900 });
        vi.mocked(store.updateProcess).mockRejectedValueOnce(new Error('claim write failed'));
        await expect(maybeAutoCompactAfterResponse(store as any, bridge, proc.id)).rejects.toThrow('claim write failed');
        expect(bridge.enqueue).not.toHaveBeenCalled();
        expect((await autoState())?.lastEvaluatedTurnIndex).toBeUndefined();
    });

    it.each([false, true])('preserves admission error and surfaces settlement persistence failure (%s)', async settlementFails => {
        await enable();
        await respond({ currentTokens: 700 });
        await store.updateProcess(proc.id, { currentTokens: 900 });
        bridge.enqueue.mockRejectedValueOnce(new Error('admission rejected'));
        const originalUpdate = vi.mocked(store.updateProcess).getMockImplementation()!;
        vi.mocked(store.updateProcess).mockImplementation(async (id, updates) => {
            if (settlementFails && (updates.metadata?.autoCompact as any)?.lastResult) throw new Error('settlement write failed');
            return originalUpdate(id, updates);
        });
        const warn = vi.spyOn(getLogger(), 'warn').mockImplementation(() => {});
        const result = await maybeAutoCompactAfterResponse(store as any, bridge, proc.id);
        expect(result).toEqual({ action: 'failed', error: 'admission rejected',
            ...(settlementFails ? { settlementError: 'settlement write failed' } : {}) });
        if (settlementFails) {
            expect(warn).toHaveBeenCalledWith(expect.any(String), expect.stringContaining('settlement write failed; original compaction error: admission rejected'));
            expect((await autoState())?.lastResult).toBeUndefined();
        } else {
            expect(await autoState()).toMatchObject({ consecutiveFailures: 1, lastResult: { outcome: 'failed', error: 'admission rejected' } });
        }
        expect(compactTasks()).toHaveLength(0);
        expect(compactSession).not.toHaveBeenCalled();
    });

    it('does not publish settings or resume when persistence fails', async () => {
        vi.mocked(store.updateProcess).mockRejectedValueOnce(new Error('settings write failed'));
        await expect(enable()).rejects.toThrow('settings write failed');
        expect(await autoState()).toBeUndefined();
        await enable();
        await store.updateProcess(proc.id, { metadata: { ...(await current()).metadata!,
            autoCompact: { ...(await autoState())!, consecutiveFailures: 2, paused: { reason: 'failures', at: '' } },
        } });
        vi.mocked(store.updateProcess).mockRejectedValueOnce(new Error('resume write failed'));
        await expect(resumeAutoCompact(store as any, proc.id, 'ws-a')).rejects.toThrow('resume write failed');
        expect(await autoState()).toMatchObject({ consecutiveFailures: 2, paused: { reason: 'failures' } });
        expect(compactTasks()).toHaveLength(0);
    });

    it.each([799, 800, 801])('settles absolute usage independently of unknown or changed model limits (%s)', async currentTokens => {
        await enable();
        await respond({ currentTokens: 900 });
        const task = queuedCompact()!;
        await store.updateProcess(proc.id, { currentTokens, tokenLimit: undefined,
            metadata: { ...(await current()).metadata!, compaction: { ...(await current()).metadata!.compaction!, state: 'completed' } },
        });
        const state = await settleAutoCompaction(store as any, proc.id, task.id, {});
        expect(state?.lastResult?.outcome).toBe(currentTokens > 800 ? 'insufficient' : 'succeeded');
    });

    it('propagates a settlement write failure without publishing a successful outcome', async () => {
        await enable();
        await respond();
        const task = queuedCompact()!;
        await store.updateProcess(proc.id, { currentTokens: 300,
            metadata: { ...(await current()).metadata!, compaction: { ...(await current()).metadata!.compaction!, state: 'completed' } },
        });
        vi.mocked(store.updateProcess).mockRejectedValueOnce(new Error('outcome write failed'));
        await expect(settleAutoCompaction(store as any, proc.id, task.id, {})).rejects.toThrow('outcome write failed');
        expect(await autoState()).toMatchObject({ taskId: task.id, consecutiveFailures: 0 });
        expect((await autoState())?.lastResult).toBeUndefined();
    });

    it('rejects unsupported direct settings writes without persisting or compacting', async () => {
        await expect(saveAutoCompactSettings(store as any, proc.id, 'ws-a', { enabled: true, thresholdPercent: 80 } as any))
            .rejects.toMatchObject({ statusCode: 400, code: 'INVALID_AUTO_COMPACT_SETTINGS' });
        expect(await autoState()).toBeUndefined();
        expect(compactTasks()).toHaveLength(0);
    });

    it('admits at most one attempt per response across concurrent checks', async () => {
        await enable();
        await respond({ currentTokens: 500, tokenLimit: LIMIT });
        await store.updateProcess(proc.id, { currentTokens: 950 });
        const results = await Promise.all([1, 2, 3].map(() => maybeAutoCompactAfterResponse(store as any, bridge, proc.id)));
        expect(results.filter(result => result.action === 'queued')).toHaveLength(1);
        expect(compactTasks()).toHaveLength(1);
    });

    it('keeps response claim and admission atomic against a concurrent manual request', async () => {
        await enable();
        await respond({ currentTokens: 500 });
        await store.updateProcess(proc.id, { currentTokens: 950 });
        let entered!: () => void;
        let release!: () => void;
        const claimed = new Promise<void>(resolve => { entered = resolve; });
        const proceed = new Promise<void>(resolve => { release = resolve; });
        const originalUpdate = vi.mocked(store.updateProcess).getMockImplementation()!;
        vi.mocked(store.updateProcess).mockImplementation(async (id, updates) => {
            const result = await originalUpdate(id, updates);
            if ((updates.metadata?.autoCompact as any)?.lastEvaluatedTurnIndex === 0
                && !updates.metadata?.compaction && !(updates.metadata?.autoCompact as any)?.lastResult) {
                entered();
                await proceed;
            }
            return result;
        });
        const automatic = maybeAutoCompactAfterResponse(store as any, bridge, proc.id);
        await claimed;
        const manual = compactProcess(store as any, await current(), 'manual', bridge);
        release();
        const [auto, request] = await Promise.all([automatic, manual]);
        expect(auto).toMatchObject({ action: 'queued', taskId: request.taskId });
        expect(compactTasks()).toHaveLength(1);
        expect((await current()).metadata?.compaction?.customInstructions).toBeUndefined();
    });

    it('does not add an automatic compaction while a manual one is pending', async () => {
        await enable();
        await respond({ currentTokens: 100, tokenLimit: LIMIT });
        await store.updateProcess(proc.id, { status: 'running' });
        const manual = await compactProcess(store as any, await current(), 'manual', bridge);
        expect(manual.taskId).toBeDefined();
        await respond({ currentTokens: 950, tokenLimit: LIMIT });
        expect(compactTasks().map(task => task.id)).toEqual([manual.taskId]);
        expect(await autoState()).toMatchObject({ lastEvaluatedTurnIndex: 1 });
        expect((await autoState())?.taskId).toBeUndefined();
    });

    it('places automatic compaction before already-buffered turns', async () => {
        await enable();
        await store.updateProcess(proc.id, { pendingMessages: [
            { id: 'p1', content: 'p1', createdAt: new Date().toISOString(), provider: 'codex' },
        ] } as any);
        await respond({ currentTokens: 950, tokenLimit: LIMIT });
        expect(queue.getQueued().map(task => task.payload.kind === 'compact' ? 'compact' : task.id)).toEqual(['compact', `pending-${proc.id}-p1`]);
        expect((await current()).pendingMessages?.map(message => message.id)).toEqual(['p1']);
    });

    it.each(['success', 'failure', 'cancel'] as const)('runs boundary compaction before queued users and delegated reviews (%s)', async outcome => {
        await enable();
        const first = queue.enqueue({ id: 'first', processId: proc.id, type: 'chat', priority: 'normal',
            payload: { kind: 'chat', processId: proc.id, prompt: 'first' }, config: {} });
        queue.markStarted(first);
        const user = queue.enqueue({ id: 'user', processId: proc.id, type: 'chat', priority: 'high',
            payload: { kind: 'chat', processId: proc.id, prompt: 'user' }, config: {} });
        const review = { id: 'review', relayRequestId: 'review', content: 'delegated review',
            createdAt: new Date().toISOString(), provider: 'codex' as const,
            context: { source: 'delegation' } };
        await store.updateProcess(proc.id, { pendingMessages: [review] });
        const result = await executor.execute(queue.getTask(first)!);
        queue.markCompleted(first, result.result);
        const compact = queuedCompact()!;
        expect(queue.getTask(user)!.config.processPredecessorId).toBe(compact.id);
        queue.moveToTop(user);
        expect(queue.peek()!.id).toBe(compact.id);
        expect((await current()).pendingMessages).toEqual([review]);

        if (outcome === 'cancel') {
            expect(await cancelQueuedCompaction(store as any, await current(), bridge)).toBe(true);
            // Recovery still owns the buffered review after queued cancellation.
            await executor.recoverPendingMessages('ws-a', proc.id);
        } else {
            let finish!: (result: any) => void;
            let reject!: (error: Error) => void;
            let entered!: () => void;
            const started = new Promise<void>(resolve => { entered = resolve; });
            compactSession.mockImplementationOnce(() => {
                entered();
                return new Promise((resolve, fail) => { finish = resolve; reject = fail; });
            });
            queue.markStarted(compact.id);
            const running = executor.execute(compact);
            await started;
            const delivery = new ProcessMessageDeliveryService({ store: store as any, bridge });
            const arrival = await delivery.deliver(await current(), { content: 'during', displayContent: 'during',
                deliveryMode: 'enqueue', pasteExternalized: false, provider: 'codex' });
            expect(arrival.taskId).toBeDefined();
            expect(queue.peek()).toBeUndefined();
            expect(await cancelQueuedCompaction(store as any, await current(), bridge)).toBe(false);
            if (outcome === 'failure') reject(new Error('boundary compaction failed'));
            else finish({ success: true, tokensRemoved: 700 });
            const settled = await running;
            if (settled.success) queue.markCompleted(compact.id, settled.result);
            else queue.markFailed(compact.id, settled.error!);
            expect(settled.success).toBe(outcome === 'success');
        }
        // Disable new attempts while draining the original ordered work.
        await saveAutoCompactSettings(store as any, proc.id, 'ws-a', { enabled: false, thresholdTokens: 800 });
        const prompts: string[] = [];
        const runner = vi.mocked((executor as any).executors.runner.run);
        runner.mockImplementation(async (task: QueuedTask, opts: any) => {
            prompts.push(task.payload.prompt as string);
            await store.updateProcess(proc.id, { status: 'completed' });
            await opts.onDrainPendingMessages(proc.id, task.id);
            return { success: true, durationMs: 0 };
        });
        for (let i = 0; i < 4 && queue.peek(); i++) await run(queue.peek() as QueuedTask);
        expect(prompts).toEqual(outcome === 'cancel' ? ['user', 'delegated review'] : ['user', 'delegated review', 'during']);
        expect((await current()).pendingMessages).toEqual([]);
        expect((await current()).conversationTurns?.filter(turn => turn.relayRequestId === 'review')).toHaveLength(1);
        expect(queue.peek()).toBeUndefined();
    });

    it('counts insufficient and failed attempts, pauses after two, and resumes explicitly', async () => {
        await enable();
        compactSession.mockResolvedValueOnce({ success: true, messagesRemoved: 1, tokensRemoved: 10 });
        await respond({ currentTokens: 900, tokenLimit: LIMIT });
        await run(queuedCompact()!);
        expect(await autoState()).toMatchObject({ consecutiveFailures: 1, lastResult: { outcome: 'insufficient', tokensAfter: 890 } });
        expect((await autoState())?.paused).toBeUndefined();

        compactSession.mockRejectedValueOnce(new Error('provider exploded'));
        await respond({ currentTokens: 900, tokenLimit: LIMIT });
        await run(queuedCompact()!);
        expect(await autoState()).toMatchObject({ consecutiveFailures: 2, paused: { reason: 'failures' },
            lastResult: { outcome: 'failed', error: expect.stringContaining('provider exploded') } });

        await respond({ currentTokens: 950, tokenLimit: LIMIT });
        expect(queuedCompact()).toBeUndefined();

        const resumed = await resumeAutoCompact(store as any, proc.id, 'ws-a');
        expect(resumed?.paused).toBeUndefined();
        expect(resumed?.consecutiveFailures).toBe(0);
        expect(queuedCompact()).toBeUndefined();
        await respond({ currentTokens: 950, tokenLimit: LIMIT });
        await run(queuedCompact()!);
        expect(await autoState()).toMatchObject({ consecutiveFailures: 0, lastResult: { outcome: 'succeeded' } });
    });

    it('pauses immediately for an unsupported provider; changing the setting re-arms it', async () => {
        await enable();
        compactSession.mockRejectedValueOnce(new CompactUnsupportedError('codex'));
        await respond({ currentTokens: 900, tokenLimit: LIMIT });
        await run(queuedCompact()!);
        expect(await autoState()).toMatchObject({ paused: { reason: 'unsupported' }, lastResult: { outcome: 'unsupported' } });
        await saveAutoCompactSettings(store as any, proc.id, 'ws-a', { enabled: true, thresholdTokens: 850 });
        expect((await autoState())?.paused).toBeUndefined();
    });

    it('settles a cancelled queued automatic compaction without counting a failure', async () => {
        await enable();
        await respond({ currentTokens: 900, tokenLimit: LIMIT });
        const task = queuedCompact()!;
        expect(await cancelQueuedCompaction(store as any, await current(), bridge)).toBe(true);
        // The next response reconciles the stale automatic task and may retry.
        await respond({ currentTokens: 900, tokenLimit: LIMIT });
        const state = await autoState();
        expect(state?.consecutiveFailures).toBe(0);
        expect(state?.taskId).not.toBe(task.id);
        expect(queuedCompact()).toBeDefined();
        expect(autoCompactCancelledMetadata({ type: 'chat', autoCompact: { enabled: true, thresholdTokens: 800, taskId: 'x' } }, 'x').autoCompact)
            .toMatchObject({ lastResult: { outcome: 'cancelled' } });
    });

    it('settles an attempt interrupted by a restart as failed on the next response', async () => {
        await enable();
        const meta = (await current()).metadata!;
        await store.updateProcess(proc.id, { metadata: { ...meta,
            autoCompact: { ...(meta.autoCompact as object), taskId: 'gone', lastEvaluatedTurnIndex: -1 },
            compaction: { state: 'failed', taskId: 'gone', priorStatus: 'completed', startedAt: new Date().toISOString(), error: 'Compaction interrupted by server restart' },
        } as any });
        await respond({ currentTokens: 100, tokenLimit: LIMIT });
        expect(await autoState()).toMatchObject({ consecutiveFailures: 1,
            lastResult: { outcome: 'failed', error: 'Compaction interrupted by server restart' } });
        expect((await autoState())?.taskId).toBeUndefined();
    });

    it('leaves Codex compaction to Codex only when background compaction is turned on', async () => {
        await enable();
        expect(await maybeAutoCompactAfterResponse(store as any, bridge, proc.id, undefined, { codexBackgroundCompaction: true }))
            .toEqual({ action: 'skipped', reason: 'provider-native' });
        expect(compactTasks()).toHaveLength(0);
        await respond({ currentTokens: 900, tokenLimit: LIMIT });
        expect(queuedCompact()).toBeDefined();
    });

    it.each(['copilot', 'claude'])('leaves compaction to %s, which compacts in the background itself', async provider => {
        await store.updateProcess(proc.id, { metadata: { ...(await current()).metadata!, provider } as any });
        await enable();
        await respond({ currentTokens: 900, tokenLimit: LIMIT });
        expect(compactTasks()).toHaveLength(0);
        expect(await autoState()).toMatchObject({ enabled: true, consecutiveFailures: 0 });
        expect((await autoState())?.paused).toBeUndefined();
    });

    it('validates settings', () => {
        for (const thresholdTokens of [1, 700000, Number.MAX_SAFE_INTEGER]) {
            expect(parseAutoCompactSettings({ enabled: true, thresholdTokens })).toEqual({ enabled: true, thresholdTokens });
        }
        for (const thresholdTokens of [0, -1, 80.5, '80', NaN, Infinity, -Infinity, Number.MAX_SAFE_INTEGER + 1, undefined, null]) {
            expect(typeof parseAutoCompactSettings({ enabled: true, thresholdTokens })).toBe('string');
        }
        expect(typeof parseAutoCompactSettings({ thresholdPercent: 80 })).toBe('string');
        expect(typeof parseAutoCompactSettings({ enabled: true, thresholdPercent: 80 })).toBe('string');
        expect(typeof parseAutoCompactSettings({ enabled: true, thresholdPercent: 80, thresholdTokens: 700000 })).toBe('string');
        for (const body of [null, [], 'bad', false]) expect(typeof parseAutoCompactSettings(body)).toBe('string');
    });
});

describe('auto-compact queued cancellation through the workspace router', () => {
    it('records a router-cancelled automatic task as cancelled', async () => {
        const { MultiRepoQueueRouter } = await import('../../../src/server/queue/multi-repo-queue-router');
        const { RepoQueueRegistry } = await import('@plusplusoneplusplus/forge');
        const store = createMockProcessStore();
        const router = new MultiRepoQueueRouter(new RepoQueueRegistry(), store as any, { aiService: sdk.service, autoStart: false });
        try {
            await store.addProcess({ id: 'queue_s', type: 'chat', status: 'completed', startTime: new Date(), promptPreview: 's',
                sdkSessionId: 'sess', currentTokens: 900, tokenLimit: 1000, workingDirectory: process.cwd(),
                conversationTurns: [{ role: 'assistant', content: 'r', timestamp: new Date(), turnIndex: 0, timeline: [] }],
                metadata: { type: 'chat', workspaceId: 'ws-a', provider: 'codex', mode: 'sentinel' } });
            router.registerRepoId('ws-a', process.cwd());
            await saveAutoCompactSettings(store as any, 'queue_s', 'ws-a', { enabled: true, thresholdTokens: 800 });
            const result = await maybeAutoCompactAfterResponse(store as any, router, 'queue_s');
            expect(result.action).toBe('queued');
            const taskId = (result as { taskId: string }).taskId;
            expect(router.cancelQueuedTask(taskId)).toBe(true);
            await vi.waitFor(async () => expect(readAutoCompact((await store.getProcess('queue_s'))!.metadata))
                .toMatchObject({ consecutiveFailures: 0, lastResult: { outcome: 'cancelled', turnIndex: 0 } }));
            expect((await store.getProcess('queue_s'))!.metadata!.compaction).toMatchObject({ state: 'cancelled' });
        } finally { router.dispose(); }
    });
});

describe('nativeCompactionOptions', () => {
    const chat = (autoCompact: unknown, limit: { tokenLimit?: number } = { tokenLimit: 1000 }) =>
        ({ ...limit, metadata: { type: 'chat', autoCompact } }) as any;
    const on = (thresholdTokens: number) => ({ enabled: true, thresholdTokens });

    it('maps the chat threshold to the provider\'s native trigger', () => {
        expect(nativeCompactionOptions('copilot', chat(on(600)))).toEqual({ backgroundCompactionThreshold: 0.6 });
        expect(nativeCompactionOptions('claude', chat(on(600)))).toEqual({
            environmentVariables: { CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: '60' },
        });
    });

    it('clamps the fraction so native compaction never starts too early or too late', () => {
        expect(nativeCompactionOptions('copilot', chat(on(10)))).toEqual({ backgroundCompactionThreshold: 0.1 });
        expect(nativeCompactionOptions('copilot', chat(on(5000)))).toEqual({ backgroundCompactionThreshold: 0.9 });
        expect(nativeCompactionOptions('claude', chat(on(5000))).environmentVariables).toEqual({ CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: '90' });
    });

    it('keeps provider defaults when auto-compact is off or the window is unknown', () => {
        expect(nativeCompactionOptions('copilot', undefined)).toEqual({});
        expect(nativeCompactionOptions('copilot', chat(undefined))).toEqual({});
        expect(nativeCompactionOptions('copilot', chat({ enabled: false, thresholdTokens: 600 }))).toEqual({});
        expect(nativeCompactionOptions('claude', chat(on(600), {}))).toEqual({});
        expect(nativeCompactionOptions('claude', chat(on(600), { tokenLimit: 0 }))).toEqual({});
    });

    it('returns nothing for providers CoC compacts itself', () => {
        for (const provider of ['codex', 'opencode', 'freehand'] as const) {
            expect(nativeCompactionOptions(provider, chat(on(600)))).toEqual({});
        }
        expect(nativeCompactionOptions('codex', chat(on(600)), { codexBackgroundCompaction: false })).toEqual({});
    });

    it('turns on Codex background compaction with the chat threshold as its token limit', () => {
        const settings = { codexBackgroundCompaction: true };
        expect(nativeCompactionOptions('codex', chat(on(600)), settings)).toEqual({
            codexThreadConfig: { features: { async_compaction: true }, model_auto_compact_token_limit: 600 },
        });
        // Absolute tokens: no window needed and no clamping.
        expect(nativeCompactionOptions('codex', chat(on(5000), {}), settings)).toEqual({
            codexThreadConfig: { features: { async_compaction: true }, model_auto_compact_token_limit: 5000 },
        });
        // Auto-compact off or a first turn: Codex's own limit, still in the background.
        for (const proc of [undefined, chat(undefined), chat({ enabled: false, thresholdTokens: 600 })]) {
            expect(nativeCompactionOptions('codex', proc, settings)).toEqual({ codexThreadConfig: { features: { async_compaction: true } } });
        }
        // The Codex setting never changes the other providers.
        expect(nativeCompactionOptions('copilot', chat(on(600)), settings)).toEqual({ backgroundCompactionThreshold: 0.6 });
        expect(nativeCompactionOptions('opencode', chat(on(600)), settings)).toEqual({});
    });

    it('reads the Codex setting from the config file, defaulting off', () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-native-compaction-'));
        try {
            expect(readNativeCompactionSettings(undefined)).toEqual({});
            expect(readNativeCompactionSettings(dir)).toEqual({ codexBackgroundCompaction: false });
            fs.writeFileSync(path.join(dir, 'config.yaml'), 'codex:\n  backgroundCompaction: true\n');
            expect(readNativeCompactionSettings(dir)).toEqual({ codexBackgroundCompaction: true });
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });
});

describe('project orchestrator auto-compact default', () => {
    const orchestrator = (id: string, metadata: Record<string, unknown> = {}): AIProcess => ({
        id, type: 'chat', status: 'completed', startTime: new Date(), promptPreview: 'project chat',
        workingDirectory: process.cwd(), conversationTurns: [], tokenLimit: 1_000_000, currentTokens: 300_000,
        metadata: { type: 'chat', workspaceId: 'group-p', provider: 'copilot', mode: 'ask', orchestrator: true, ...metadata },
    });

    it('defaults to 100k tokens and reads chat.orchestratorAutoCompactTokens from the config file', () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-orch-compaction-'));
        try {
            expect(readOrchestratorAutoCompactTokens(undefined)).toBe(100_000);
            expect(readOrchestratorAutoCompactTokens(dir)).toBe(100_000);
            fs.writeFileSync(path.join(dir, 'config.yaml'), 'chat:\n  orchestratorAutoCompactTokens: 60000\n');
            expect(readOrchestratorAutoCompactTokens(dir)).toBe(60_000);
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });

    it('turns auto-compact on for an orchestrator that never had a setting, so Copilot compacts well before its window fills', async () => {
        const store = createMockProcessStore();
        await store.addProcess(orchestrator('queue_orch'));
        // Before: no setting, so Copilot keeps its own default (80% of a 1M window).
        expect(nativeCompactionOptions('copilot', (await store.getProcess('queue_orch'))!)).toEqual({});

        const seeded = await ensureOrchestratorAutoCompact(store, 'queue_orch', 100_000);
        expect(seeded!.metadata!.autoCompact).toMatchObject({ enabled: true, thresholdTokens: 100_000 });
        const stored = await store.getProcess('queue_orch');
        expect(readAutoCompact(stored!.metadata)).toMatchObject({ enabled: true, thresholdTokens: 100_000 });
        expect(stored!.metadata!.orchestrator).toBe(true);
        // After: 100k of a 1M window.
        expect(nativeCompactionOptions('copilot', stored!)).toEqual({ backgroundCompactionThreshold: 0.1 });
        expect(nativeCompactionOptions('copilot', { ...stored!, tokenLimit: 400_000 })).toEqual({ backgroundCompactionThreshold: 0.25 });
    });

    it('keeps a saved setting, including a disabled one, and leaves other chats alone', async () => {
        const store = createMockProcessStore();
        await store.addProcess(orchestrator('queue_off', { autoCompact: { enabled: false, thresholdTokens: 700_000 } }));
        await store.addProcess(orchestrator('queue_own', { autoCompact: { enabled: true, thresholdTokens: 250_000 } }));
        await store.addProcess({ ...orchestrator('queue_chat'), metadata: { type: 'chat', workspaceId: 'group-p', provider: 'copilot' } });
        await ensureOrchestratorAutoCompact(store, 'queue_off', 100_000);
        await ensureOrchestratorAutoCompact(store, 'queue_own', 100_000);
        await ensureOrchestratorAutoCompact(store, 'queue_chat', 100_000);
        expect((await store.getProcess('queue_off'))!.metadata!.autoCompact).toEqual({ enabled: false, thresholdTokens: 700_000 });
        expect((await store.getProcess('queue_own'))!.metadata!.autoCompact).toEqual({ enabled: true, thresholdTokens: 250_000 });
        expect((await store.getProcess('queue_chat'))!.metadata!.autoCompact).toBeUndefined();
        expect(await ensureOrchestratorAutoCompact(store, 'missing', 100_000)).toBeUndefined();
    });

    it('lets CoC compact a Codex orchestrator once usage passes the default', async () => {
        const store = createMockProcessStore();
        await store.addProcess({ ...orchestrator('queue_codex'), sdkSessionId: 'session-codex', currentTokens: 150_000, metadata: { ...orchestrator('x').metadata, provider: 'codex' },
            conversationTurns: [
                { role: 'user', content: 'status?', timestamp: new Date(), turnIndex: 0, timeline: [] },
                { role: 'assistant', content: 'All quiet.', timestamp: new Date(), turnIndex: 1, timeline: [] },
            ] });
        const enqueue = vi.fn(async () => ({ id: 'compact-1' }));
        const bridge = { enqueue, findCompactionTask: () => undefined } as any;
        expect(await maybeAutoCompactAfterResponse(store, bridge, 'queue_codex')).toEqual({ action: 'skipped', reason: 'disabled' });
        await ensureOrchestratorAutoCompact(store, 'queue_codex', 100_000);
        const result = await maybeAutoCompactAfterResponse(store, bridge, 'queue_codex');
        expect(result.action).toBe('queued');
        expect(enqueue).toHaveBeenCalledTimes(1);
    });
});
