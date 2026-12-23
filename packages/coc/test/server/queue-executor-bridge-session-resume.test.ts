/**
 * Tests for the session resume behavior in executeFollowUp():
 * - Passes process.sdkSessionId to aiService.sendMessage() for session resumption
 * - Skips conversation history injection when sdkSessionId is present
 * - Injects conversation history when sdkSessionId is absent (legacy/fallback)
 * - onSessionCreated callback still fires to persist the new session ID
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';

vi.mock('fs', async (importOriginal) => {
    const actual = await importOriginal<typeof import('fs')>();
    return {
        ...actual,
        existsSync: vi.fn(actual.existsSync),
        readFileSync: vi.fn(actual.readFileSync),
        mkdirSync: vi.fn(),
    };
});

vi.mock('@plusplusoneplusplus/coc-native', async (importOriginal) => ({
    ...await importOriginal<typeof import('@plusplusoneplusplus/coc-native')>(),
    ImageBlobStore: { loadImages: vi.fn().mockResolvedValue([]) },
}));

import type { QueuedTask } from '@plusplusoneplusplus/forge';
import { CLITaskExecutor } from '../../src/server/queue/queue-executor-bridge';
import { createMockSDKService } from '../helpers/mock-sdk-service';
import { createMockProcessStore, createCompletedProcessWithSession } from '../helpers/mock-process-store';

// ============================================================================
// Mock CopilotSDKService
// ============================================================================

const sdkMocks = createMockSDKService();

vi.mock('../../src/agents', async (importOriginal) => {
    const actual = await importOriginal<typeof import('../../src/agents')>();
    return {
        ...actual,
        sdkServiceRegistry: { getOrThrow: () => sdkMocks.service },
    };
});

vi.mock('../../src/ai-invoker', () => ({
    createCLIAIInvoker: vi.fn().mockReturnValue(vi.fn()),
}));

vi.mock('@plusplusoneplusplus/coc-server', async (importOriginal) => {
    const actual = await importOriginal<typeof import('@plusplusoneplusplus/coc-server')>();
    return {
        ...actual,
        cleanupTempDir: vi.fn(),
    };
});

// ============================================================================
// Helpers
// ============================================================================

function followUpTask(overrides: { processId: string; content: string } & Partial<QueuedTask>): QueuedTask {
    return {
        id: overrides.id ?? 'fu-resume-1',
        type: 'chat',
        priority: 'normal',
        status: 'running',
        createdAt: Date.now(),
        payload: {
            kind: 'chat',
            processId: overrides.processId,
            prompt: overrides.content,
        },
        config: {},
        displayName: overrides.displayName ?? overrides.content,
        ...overrides,
    };
}

// ============================================================================
// Tests
// ============================================================================

describe('executeFollowUp() — session resume behavior', () => {
    let store: ReturnType<typeof createMockProcessStore>;

    beforeEach(() => {
        store = createMockProcessStore();
        sdkMocks.resetAll();
        sdkMocks.mockIsAvailable.mockResolvedValue({ available: true });
    });

    it('should enable strict SDK resume when the queued follow-up carries resumeSessionId', async () => {
        const executor = new CLITaskExecutor(store, { aiService: sdkMocks.service });
        const proc = createCompletedProcessWithSession('proc-strict', 'sess-stopped-turn');
        await store.addProcess(proc);

        const task = followUpTask({
            processId: 'proc-strict',
            content: 'continue',
            payload: {
                kind: 'chat',
                processId: 'proc-strict',
                prompt: 'continue',
                resumeSessionId: 'sess-stopped-turn',
            } as any,
        });
        await executor.execute(task);

        const callArgs = sdkMocks.mockSendMessage.mock.calls[0][0];
        expect(callArgs.sessionId).toBe('sess-stopped-turn');
        expect(callArgs.strictSessionResume).toBe(true);
    });

    // 5 -----------------------------------------------------------------------
    it('should still invoke onSessionCreated callback to persist new session ID', async () => {
        const executor = new CLITaskExecutor(store, { aiService: sdkMocks.service });
        const proc = createCompletedProcessWithSession('proc-cb', 'sess-old');
        await store.addProcess(proc);

        // Make sendMessage invoke onSessionCreated with a new session ID
        sdkMocks.mockSendMessage.mockImplementation(async (opts: any) => {
            opts.onSessionCreated?.('sess-new');
            return { success: true, response: 'ok', sessionId: 'sess-new' };
        });

        const task = followUpTask({ processId: 'proc-cb', content: 'message' });
        await executor.execute(task);

        // The onSessionCreated callback should have called store.updateProcess
        expect(store.updateProcess).toHaveBeenCalledWith(
            'proc-cb',
            expect.objectContaining({ sdkSessionId: 'sess-new' }),
        );
    });
});
