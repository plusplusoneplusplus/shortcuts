/**
 * Tests for the execute() short-circuit introduced for chat-followup tasks:
 * - Bypasses store.addProcess() for chat-followup tasks
 * - Reuses the original process entry (no ghost process)
 * - Delegates to executeFollowUp() with correct arguments
 * - Success and failure return shapes
 * - Admitted images survive settlement; non-image attachments are cleaned
 * - Cancellation guard: a follow-up cancelled before it starts leaves the chat 'cancelled'
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

vi.mock('fs', async (importOriginal) => {
    const actual = await importOriginal<typeof import('fs')>();
    return {
        ...actual,
        existsSync: vi.fn(actual.existsSync),
        readFileSync: vi.fn(actual.readFileSync),
        mkdirSync: vi.fn(),
    };
});

import { TaskQueueManager, type QueuedTask } from '@plusplusoneplusplus/forge';
import { CLITaskExecutor } from '../../src/server/queue/queue-executor-bridge';
import { createMockSDKService } from '../helpers/mock-sdk-service';
import { createMockProcessStore, createCompletedProcessWithSession } from '../helpers/mock-process-store';

// ============================================================================
// Mock CopilotSDKService
// ============================================================================

const sdkMocks = createMockSDKService();

vi.mock('@plusplusoneplusplus/coc-agent-sdk', async (importOriginal) => {
    const actual = await importOriginal<typeof import('@plusplusoneplusplus/coc-agent-sdk')>();
    return {
        ...actual,
        sdkServiceRegistry: { getOrThrow: () => sdkMocks.service },
    };
});

vi.mock('../../src/ai-invoker', () => ({
    createCLIAIInvoker: vi.fn().mockReturnValue(vi.fn()),
}));

const mockLoadImages = vi.fn().mockResolvedValue([]);
const mockCleanupTempDir = vi.fn();
vi.mock('../../src/server/core/image-utils', async (importOriginal) => {
    const actual = await importOriginal<typeof import('../../src/server/core/image-utils')>();
    return {
        ...actual,
        cleanupTempDir: (dir: string) => {
            mockCleanupTempDir(dir);
            actual.cleanupTempDir(dir);
        },
    };
});
vi.mock('../../src/server/queue/image-blob-store', async (importOriginal) => {
    const actual = await importOriginal<typeof import('../../src/server/queue/image-blob-store')>();
    return {
        ...actual,
        ImageBlobStore: {
            loadImages: (...args: any[]) => mockLoadImages(...args),
            saveImages: vi.fn(),
            deleteImages: vi.fn(),
            getBlobsDir: vi.fn(),
        },
    };
});

// ============================================================================
// Helpers
// ============================================================================

function followUpTask(overrides: { processId: string; content: string } & Partial<QueuedTask> & { attachments?: any; imageTempDir?: string }): QueuedTask {
    return {
        id: overrides.id ?? 'fu-task-1',
        type: 'chat',
        priority: 'normal',
        status: 'running',
        createdAt: Date.now(),
        payload: {
            kind: 'chat',
            processId: overrides.processId,
            prompt: overrides.content,
            attachments: overrides.attachments,
            imageTempDir: overrides.imageTempDir,
        },
        config: {},
        displayName: overrides.displayName ?? overrides.content,
        ...overrides,
    };
}

// ============================================================================
// Tests
// ============================================================================

describe('execute() short-circuit for chat-followup tasks', () => {
    let store: ReturnType<typeof createMockProcessStore>;
    const tempDirs: string[] = [];

    afterEach(() => {
        for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
    });

    function imageTask() {
        const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-attach-'));
        tempDirs.push(tempDir);
        const imagePath = path.join(tempDir, 'image.png');
        const documentPath = path.join(tempDir, 'document.txt');
        const bytes = Buffer.from('image fixture');
        fs.writeFileSync(imagePath, bytes);
        fs.writeFileSync(documentPath, 'document');
        const task = followUpTask({
            processId: 'proc-1', content: 'Describe this image', imageTempDir: tempDir,
            attachments: [{ type: 'file', path: imagePath }, { type: 'file', path: documentPath }],
        });
        return { task, imagePath, documentPath, bytes };
    }

    beforeEach(() => {
        store = createMockProcessStore();
        sdkMocks.resetAll();
        mockCleanupTempDir.mockReset();
        sdkMocks.mockIsAvailable.mockResolvedValue({ available: true });
    });

    it.each([false, true])('persists a receipt-backed trigger once (already admitted: %s), including replay', async admitted => {
        const processId = 'proc-trigger';
        const turnSource = { source: 'trigger' as const, triggerId: 'ci-monitor', deliveryId: 'ci-delivery' };
        const proc = createCompletedProcessWithSession(processId, 'sess-trigger');
        await store.addProcess(proc);
        if (admitted) {
            await store.appendConversationTurn(processId, turnIndex => ({
                role: 'user', content: 'Repair CI', timestamp: new Date(), turnIndex, timeline: [],
                relayRequestId: turnSource.deliveryId, turnSource,
            }));
        }
        const task = followUpTask({ processId, content: 'Repair CI', payload: {
            kind: 'chat', processId, prompt: 'Repair CI', mode: 'autopilot',
            relayRequestId: turnSource.deliveryId, context: turnSource,
        } });

        for (let attempt = 0; attempt < 2; attempt++) {
            const executor = new CLITaskExecutor(store, { aiService: sdkMocks.service });
            expect((await executor.execute(task)).success).toBe(true);
            const userTurns = (await store.getProcess(processId))?.conversationTurns?.filter(turn =>
                turn.role === 'user' && turn.turnSource?.deliveryId === turnSource.deliveryId);
            expect(userTurns).toEqual([expect.objectContaining({
                content: 'Repair CI', turnIndex: 2, relayRequestId: turnSource.deliveryId, turnSource,
            })]);
        }
        expect(sdkMocks.mockSendMessage).toHaveBeenCalledTimes(2);
    });

    it.each([false, true])('does not duplicate a buffered trigger after drain and replay (receipt: %s)', async hasReceipt => {
        const processId = 'proc-buffered-trigger';
        const workspaceId = 'ws-trigger';
        const turnSource = { source: 'trigger' as const, triggerId: 'ci-monitor', deliveryId: 'ci-buffered' };
        const proc = createCompletedProcessWithSession(processId, 'sess-trigger');
        await store.addProcess({
            ...proc, metadata: { workspaceId }, pendingMessages: [{
                id: 'ci-buffered', content: 'Repair CI', displayContent: 'CI repair request',
                createdAt: new Date().toISOString(), mode: 'autopilot', context: turnSource,
                ...(hasReceipt ? { relayRequestId: turnSource.deliveryId } : {}),
            }],
        });
        const queue = new TaskQueueManager();
        const executor = new CLITaskExecutor(store, { aiService: sdkMocks.service });
        executor.setQueueManager(queue);
        await executor.recoverPendingMessages(workspaceId, processId);
        const task = queue.getQueued()[0];
        expect(task).toBeDefined();
        expect((await store.getProcess(processId))?.pendingMessages).toEqual([]);
        for (let attempt = 0; attempt < 2; attempt++) {
            const replayExecutor = new CLITaskExecutor(store, { aiService: sdkMocks.service });
            expect((await replayExecutor.execute(task)).success).toBe(true);
            expect((await store.getProcess(processId))?.conversationTurns?.filter(turn =>
                turn.role === 'user' && turn.turnSource?.triggerId === turnSource.triggerId))
                .toEqual([expect.objectContaining({ content: 'CI repair request', turnIndex: 2, turnSource })]);
        }
    });

    it('creates a user turn for a direct wakeup without prior persistence', async () => {
        const processId = 'proc-direct-wakeup';
        await store.addProcess(createCompletedProcessWithSession(processId, 'sess-wakeup'));
        const turnSource = { source: 'wakeup' as const, wakeupId: 'direct-wakeup' };
        const executor = new CLITaskExecutor(store, { aiService: sdkMocks.service });
        await executor.executeFollowUp(processId, 'Check CI', undefined, 'autopilot',
            undefined, undefined, undefined, undefined, turnSource);
        expect((await store.getProcess(processId))?.conversationTurns?.filter(turn =>
            turn.role === 'user' && turn.turnSource?.wakeupId === turnSource.wakeupId))
            .toEqual([expect.objectContaining({ turnIndex: 2, turnSource })]);
    });

    it('reuses a deferred trigger turn across execution and replay', async () => {
        const processId = 'proc-deferred-trigger';
        const turnSource = { source: 'trigger' as const, triggerId: 'ci-monitor', deliveryId: 'ci-deferred' };
        const message = {
            id: turnSource.deliveryId, relayRequestId: turnSource.deliveryId,
            content: 'Repair CI', displayContent: 'CI repair request', context: turnSource,
            createdAt: new Date().toISOString(),
        };
        await store.addProcess({
            ...createCompletedProcessWithSession(processId, 'sess-trigger'), pendingMessages: [message],
        });
        const task = followUpTask({ processId, content: message.content, payload: {
            kind: 'chat', processId, prompt: message.content, mode: 'autopilot',
            deferredMessage: message, relayRequestId: message.relayRequestId, context: turnSource,
        } });
        for (let attempt = 0; attempt < 2; attempt++) {
            const executor = new CLITaskExecutor(store, { aiService: sdkMocks.service });
            expect((await executor.execute(task)).success).toBe(true);
            const proc = await store.getProcess(processId);
            expect(proc?.pendingMessages).toEqual([]);
            expect(proc?.conversationTurns?.filter(turn =>
                turn.role === 'user' && turn.turnSource?.deliveryId === turnSource.deliveryId))
                .toEqual([expect.objectContaining({ content: message.displayContent, turnIndex: 2, turnSource })]);
        }
    });

    it('reuses the buffered trigger turn after a failed enqueue', async () => {
        const processId = 'proc-enqueue-retry';
        const workspaceId = 'ws-trigger';
        const turnSource = { source: 'trigger' as const, triggerId: 'ci-monitor' };
        await store.addProcess({
            ...createCompletedProcessWithSession(processId, 'sess-trigger'),
            metadata: { workspaceId }, pendingMessages: [{
                id: 'pending-trigger', content: 'Repair CI', context: turnSource,
                createdAt: new Date().toISOString(), mode: 'autopilot',
            }],
        });
        const queue = new TaskQueueManager();
        const executor = new CLITaskExecutor(store, { aiService: sdkMocks.service });
        executor.setQueueManager(queue);
        vi.spyOn(queue, 'enqueue').mockImplementationOnce(() => { throw new Error('Queue unavailable'); });
        await expect(executor.recoverPendingMessages(workspaceId, processId)).rejects.toThrow('Queue unavailable');
        await executor.recoverPendingMessages(workspaceId, processId);
        expect((await executor.execute(queue.getQueued()[0])).success).toBe(true);
        expect((await store.getProcess(processId))?.conversationTurns?.filter(turn =>
            turn.role === 'user' && turn.turnSource?.triggerId === turnSource.triggerId))
            .toEqual([expect.objectContaining({ content: 'Repair CI', relayRequestId: 'pending:pending-trigger' })]);
    });

    // 1 -----------------------------------------------------------------------
    it('should NOT call store.addProcess for chat-followup tasks', async () => {
        const executor = new CLITaskExecutor(store, { aiService: sdkMocks.service });
        const proc = createCompletedProcessWithSession('proc-1', 'sess-1');
        await store.addProcess(proc);

        const task = followUpTask({ processId: 'proc-1', content: 'follow up' });

        // Clear the seeding call so we can assert no subsequent calls
        (store.addProcess as ReturnType<typeof vi.fn>).mockClear();

        await executor.execute(task);

        expect(store.addProcess).not.toHaveBeenCalled();
    });

    // 2 -----------------------------------------------------------------------
    it('should call executeFollowUp with correct arguments', async () => {
        const executor = new CLITaskExecutor(store, { aiService: sdkMocks.service });
        const proc = createCompletedProcessWithSession('proc-1', 'sess-1');
        await store.addProcess(proc);

        const spy = vi.spyOn(CLITaskExecutor.prototype as any, 'executeFollowUp');

        const attachments = [{ type: 'file', path: '/a.ts', displayName: 'a.ts' }];
        const task = followUpTask({ processId: 'proc-1', content: 'follow up', attachments });

        await executor.execute(task);

        // 10th arg = per-turn reasoningEffort override; 11th = strict resume
        // session id; 12th = per-message turn options; 13th = prepared sandbox (none here).
        expect(spy).toHaveBeenCalledWith('proc-1', 'follow up', attachments, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, {}, undefined);

        spy.mockRestore();
    });

    // 3 -----------------------------------------------------------------------
    it('should return success result on follow-up completion', async () => {
        const executor = new CLITaskExecutor(store, { aiService: sdkMocks.service });
        const proc = createCompletedProcessWithSession('proc-1', 'sess-1');
        await store.addProcess(proc);

        const task = followUpTask({ processId: 'proc-1', content: 'follow up' });

        const result = await executor.execute(task);

        expect(result.success).toBe(true);
        expect(typeof result.durationMs).toBe('number');
        expect(result.durationMs).toBeGreaterThanOrEqual(0);
    });

    // 4 -----------------------------------------------------------------------
    it('should return failure result on follow-up error', async () => {
        const executor = new CLITaskExecutor(store, { aiService: sdkMocks.service });
        const proc = createCompletedProcessWithSession('proc-1', 'sess-1');
        await store.addProcess(proc);

        const spy = vi.spyOn(CLITaskExecutor.prototype as any, 'executeFollowUp');
        spy.mockRejectedValue(new Error('boom'));

        const task = followUpTask({ processId: 'proc-1', content: 'follow up' });

        const result = await executor.execute(task);

        expect(result.success).toBe(false);
        expect(result.error).toBeInstanceOf(Error);
        expect((result.error as Error).message).toContain('boom');
        expect(typeof result.durationMs).toBe('number');

        spy.mockRestore();
    });

    // 5 -----------------------------------------------------------------------
    it.each(['success', 'error', 'cancel'] as const)('retains image bytes after an admitted follow-up SDK %s', async outcome => {
        const executor = new CLITaskExecutor(store, { aiService: sdkMocks.service });
        const proc = createCompletedProcessWithSession('proc-1', 'sess-1');
        proc.metadata = { ...proc.metadata, provider: 'claude' };
        await store.addProcess(proc);

        const { task, imagePath, documentPath, bytes } = imageTask();
        sdkMocks.mockSendMessage.mockImplementation(async options => {
            expect(fs.readFileSync(imagePath)).toEqual(bytes);
            if (outcome === 'cancel') {
                await executor.cancelProcess('proc-1');
                expect(options.signal?.aborted).toBe(true);
            }
            if (outcome !== 'success') throw new Error(outcome);
            return { success: true, response: 'done', sessionId: 'sess-1', toolCalls: [] };
        });

        await executor.execute(task);

        expect(sdkMocks.mockSendMessage).toHaveBeenCalledOnce();
        expect(fs.readFileSync(imagePath)).toEqual(bytes);
        expect(fs.existsSync(documentPath)).toBe(false);
    });

    // 6 -----------------------------------------------------------------------
    it('retains images when the follow-up executor throws before settlement', async () => {
        const executor = new CLITaskExecutor(store, { aiService: sdkMocks.service });
        const proc = createCompletedProcessWithSession('proc-1', 'sess-1');
        await store.addProcess(proc);

        const spy = vi.spyOn(CLITaskExecutor.prototype as any, 'executeFollowUp');
        spy.mockRejectedValue(new Error('boom'));

        const { task, imagePath, documentPath, bytes } = imageTask();

        await executor.execute(task);

        expect(fs.readFileSync(imagePath)).toEqual(bytes);
        expect(fs.existsSync(documentPath)).toBe(false);

        spy.mockRestore();
    });

    // 7 -----------------------------------------------------------------------
    it('marks the chat stopped, not completed, when a follow-up is cancelled before it starts', async () => {
        const executor = new CLITaskExecutor(store, { aiService: sdkMocks.service });
        const proc = createCompletedProcessWithSession('proc-1', 'sess-1');
        // Simulate api-handler having set the process to 'running' before enqueueing
        await store.addProcess({ ...proc, status: 'running' });

        const task = followUpTask({ processId: 'proc-1', content: 'follow up' });

        executor.cancel(task.id);
        const result = await executor.execute(task);

        expect(store.updateProcess).toHaveBeenCalledWith('proc-1', expect.objectContaining({ status: 'cancelled' }));
        expect(result.success).toBe(false);
        expect(result.error).toBeInstanceOf(Error);
        expect((result.error as Error).message).toBe('Task cancelled');
        expect(result.durationMs).toBe(0);
    });

    // 8 -----------------------------------------------------------------------
    it('should NOT create ghost process entry for follow-up tasks', async () => {
        const executor = new CLITaskExecutor(store, { aiService: sdkMocks.service });
        const proc = createCompletedProcessWithSession('proc-1', 'sess-1');
        await store.addProcess(proc);

        const task = followUpTask({ id: 'fu-task-1', processId: 'proc-1', content: 'follow up' });

        // Clear seeding call
        (store.addProcess as ReturnType<typeof vi.fn>).mockClear();

        await executor.execute(task);

        expect(store.addProcess).not.toHaveBeenCalled();
        expect(await store.getProcess('queue_fu-task-1')).toBeUndefined();
        expect(await store.getProcess('proc-1')).toBeDefined();
    });

    // 9 -----------------------------------------------------------------------
    it('should preserve original displayName after follow-up (not overwrite with generic turn count)', async () => {
        const executor = new CLITaskExecutor(store, { aiService: sdkMocks.service });
        const proc = createCompletedProcessWithSession('proc-1', 'sess-1');
        await store.addProcess(proc);

        const task = followUpTask({ processId: 'proc-1', content: 'follow up', displayName: 'AI-generated title' });

        await executor.execute(task);

        expect(task.displayName).toBe('AI-generated title');
    });

    // 10 ----------------------------------------------------------------------
    it('should preserve original displayName after follow-up failure', async () => {
        const executor = new CLITaskExecutor(store, { aiService: sdkMocks.service });
        const proc = createCompletedProcessWithSession('proc-1', 'sess-1');
        await store.addProcess(proc);

        const spy = vi.spyOn(CLITaskExecutor.prototype as any, 'executeFollowUp');
        spy.mockRejectedValue(new Error('boom'));

        const task = followUpTask({ processId: 'proc-1', content: 'follow up', displayName: 'AI-generated title' });

        await executor.execute(task);

        expect(task.displayName).toBe('AI-generated title');

        spy.mockRestore();
    });

    // 11 ----------------------------------------------------------------------
    it('should not perform extra queue transitions while executing a requeued follow-up', async () => {
        const executor = new CLITaskExecutor(store, { aiService: sdkMocks.service });
        const proc = createCompletedProcessWithSession('proc-1', 'sess-1');
        await store.addProcess(proc);

        // Wire up a mock queue manager
        const mockQueueManager = {
            reActivate: vi.fn(),
            requeueFromHistory: vi.fn(),
            returnToHistory: vi.fn(),
            markCompleted: vi.fn(),
            updateTask: vi.fn(),
        };
        executor.setQueueManager(mockQueueManager as any);

        const task = followUpTask({
            processId: 'proc-1',
            content: 'follow up',
        });

        await executor.execute(task);

        expect(mockQueueManager.reActivate).not.toHaveBeenCalled();
        expect(mockQueueManager.requeueFromHistory).not.toHaveBeenCalled();
        expect(mockQueueManager.returnToHistory).not.toHaveBeenCalled();
        expect(mockQueueManager.markCompleted).not.toHaveBeenCalled();
    });

    // 12 — regression: task.payload must not be mutated after execute -----------
    it('should leave task.payload intact after successful follow-up execution', async () => {
        const executor = new CLITaskExecutor(store, { aiService: sdkMocks.service });
        const proc = createCompletedProcessWithSession('proc-1', 'sess-1');
        await store.addProcess(proc);

        const attachments = [{ type: 'file', path: '/a.ts', displayName: 'a.ts' }];
        const task = followUpTask({
            processId: 'proc-1',
            content: 'follow up',
            attachments,
            imageTempDir: '/tmp/img-123',
        });

        await executor.execute(task);

        const payload = task.payload as any;
        expect(payload.processId).toBe('proc-1');
        expect(payload.attachments).toEqual(attachments);
        expect(payload.imageTempDir).toBe('/tmp/img-123');
    });

    // 13 — regression: task.payload must not be mutated after follow-up failure --
    it('should leave task.payload intact after failed follow-up execution', async () => {
        const executor = new CLITaskExecutor(store, { aiService: sdkMocks.service });
        const proc = createCompletedProcessWithSession('proc-1', 'sess-1');
        await store.addProcess(proc);

        const spy = vi.spyOn(CLITaskExecutor.prototype as any, 'executeFollowUp');
        spy.mockRejectedValue(new Error('boom'));

        const attachments = [{ type: 'file', path: '/b.ts', displayName: 'b.ts' }];
        const task = followUpTask({
            processId: 'proc-1',
            content: 'follow up',
            attachments,
            imageTempDir: '/tmp/img-456',
        });

        await executor.execute(task);

        const payload = task.payload as any;
        expect(payload.processId).toBe('proc-1');
        expect(payload.attachments).toEqual(attachments);
        expect(payload.imageTempDir).toBe('/tmp/img-456');

        spy.mockRestore();
    });

    // 14 — regression: task.payload must not be mutated on cancellation ---------
    it('should leave task.payload intact when cancelled before execution', async () => {
        const executor = new CLITaskExecutor(store, { aiService: sdkMocks.service });
        const proc = createCompletedProcessWithSession('proc-1', 'sess-1');
        await store.addProcess({ ...proc, status: 'running' });

        const attachments = [{ type: 'file', path: '/c.ts', displayName: 'c.ts' }];
        const task = followUpTask({
            processId: 'proc-1',
            content: 'follow up',
            attachments,
            imageTempDir: '/tmp/img-789',
        });

        executor.cancel(task.id);
        await executor.execute(task);

        const payload = task.payload as any;
        expect(payload.processId).toBe('proc-1');
        expect(payload.attachments).toEqual(attachments);
        expect(payload.imageTempDir).toBe('/tmp/img-789');
    });
});
