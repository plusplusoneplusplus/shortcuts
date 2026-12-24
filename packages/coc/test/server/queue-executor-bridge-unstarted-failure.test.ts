/**
 * A new chat that fails before its conversation is saved keeps a failed record,
 * so its id still opens after the queue forgets the task.
 */

import * as path from 'path';
import { describe, it, expect, beforeEach, vi } from 'vitest';

vi.mock('fs', async (importOriginal) => {
    const actual = await importOriginal<typeof import('fs')>();
    return {
        ...actual,
        existsSync: vi.fn(actual.existsSync),
        readFileSync: vi.fn(actual.readFileSync),
        mkdirSync: vi.fn(),
        promises: {
            ...actual.promises,
            readdir: vi.fn(async () => []),
            mkdir: vi.fn().mockResolvedValue(undefined),
        },
    };
});

import type { QueuedTask } from '@plusplusoneplusplus/forge';
import { CLITaskExecutor } from '../../src/server/queue/queue-executor-bridge';
import { createMockSDKService } from '../helpers/mock-sdk-service';
import { createMockProcessStore } from '../helpers/mock-process-store';

// ============================================================================
// Mock CopilotSDKService
// ============================================================================

const sdkMocks = createMockSDKService();
const { mockSendMessage, mockIsAvailable } = sdkMocks;

vi.mock('@plusplusoneplusplus/forge', async (importOriginal) => {
    const actual = await importOriginal<typeof import('@plusplusoneplusplus/forge')>();
    return {
        ...actual,
        sdkServiceRegistry: { getOrThrow: () => sdkMocks.service },
    };
});
vi.mock('../../src/agents', async (importOriginal) => {
    const actual = await importOriginal<typeof import('../../src/agents')>();
    return {
        ...actual,
        sdkServiceRegistry: { getOrThrow: () => sdkMocks.service },
    };
});
vi.mock('../../src/server/tasks/task-yaml', async (importOriginal) => ({
    ...await importOriginal<typeof import('../../src/server/tasks/task-yaml')>(),
    gatherFeatureContext: vi.fn().mockResolvedValue({
        description: '',
        planContent: undefined,
        specContent: undefined,
        relatedFiles: [],
    }),
}));

vi.mock('../../src/ai-invoker', () => ({
    createCLIAIInvoker: vi.fn().mockReturnValue(vi.fn()),
}));

const mockLoadImages = vi.fn().mockResolvedValue([]);
vi.mock('@plusplusoneplusplus/coc-server', async (importOriginal) => {
    const actual = await importOriginal<typeof import('@plusplusoneplusplus/coc-server')>();
    return {
        ...actual,
    };
});

// Spy on resolveTaskRoot so we can assert what workspaceId was passed
const mockResolveTaskRoot = vi.fn();
vi.mock('@plusplusoneplusplus/coc-native', async (importOriginal) => ({
    ...await importOriginal<typeof import('@plusplusoneplusplus/coc-native')>(),
    ImageBlobStore: { loadImages: (...args: any[]) => mockLoadImages(...args) },
    resolveTaskRoot: (...args: any[]) => {
        mockResolveTaskRoot(...args);
        // Return a plausible result
        const opts = args[0];
        const absPath = path.join(opts.dataDir, 'repos', opts.workspaceId, 'tasks');
        return { absolutePath: absPath, repoId: opts.workspaceId, relativeFolderPath: absPath };
    },
    ensureTaskRoot: vi.fn(async (opts: any) => {
        const absPath = path.join(opts.dataDir, 'repos', opts.workspaceId, 'tasks');
        return { absolutePath: absPath, repoId: opts.workspaceId, relativeFolderPath: absPath };
    }),
}));

const WORKSPACE_ID = 'sandbox-sb1';
const DATA_DIR = path.resolve('/home/user/.coc');

function newChat(id: string): QueuedTask {
    return {
        id, type: 'chat', priority: 'normal', status: 'running', createdAt: Date.UTC(2026, 11, 18, 14, 33),
        payload: {
            kind: 'chat' as const, mode: 'autopilot', prompt: 'Replace the compat adapters', customTitle: 'Replace adapters',
            workspaceId: WORKSPACE_ID, context: { spawnedFromProcessId: 'queue_parent' },
        },
        config: { model: 'gemini-neon' },
        displayName: 'Replace adapters',
    } as QueuedTask;
}

describe('a new chat that fails before its conversation is saved', () => {
    let store: ReturnType<typeof createMockProcessStore>;

    beforeEach(() => {
        store = createMockProcessStore();
        mockSendMessage.mockReset();
        mockIsAvailable.mockReset();
        mockIsAvailable.mockResolvedValue({ available: true });
    });

    it('is kept as a failed chat with its message, so it can still be opened', async () => {
        const executor = new CLITaskExecutor(store, {
            dataDir: DATA_DIR,
            runtime: { prepareChatWorkspace: vi.fn(async () => { throw new Error('model gemini-neon is not available'); }) },
        });

        await expect(executor.execute(newChat('1797604385646-yo3j8up'))).rejects.toThrow('gemini-neon');

        expect(store.addProcess).toHaveBeenCalledOnce();
        const saved = (store.addProcess as any).mock.calls[0][0];
        expect(saved).toMatchObject({
            id: 'queue_1797604385646-yo3j8up', type: 'chat', status: 'failed', error: 'model gemini-neon is not available',
            customTitle: 'Replace adapters', parentProcessId: 'queue_parent', fullPrompt: 'Replace the compat adapters',
            metadata: { workspaceId: WORKSPACE_ID, queueTaskId: '1797604385646-yo3j8up', model: 'gemini-neon', mode: 'autopilot' },
        });
        expect(saved.conversationTurns).toEqual([expect.objectContaining({ role: 'user', turnIndex: 0, content: 'Replace the compat adapters' })]);
        expect(saved.startTime).toEqual(new Date(Date.UTC(2026, 11, 18, 14, 33)));
    });

    it('leaves a chat that already has its conversation alone', async () => {
        const executor = new CLITaskExecutor(store, {
            dataDir: DATA_DIR,
            runtime: { prepareChatWorkspace: vi.fn(async () => { throw new Error('sandbox gone'); }) },
        });
        await store.addProcess({ id: 'queue_t2', type: 'chat', status: 'running', startTime: new Date(), promptPreview: '', fullPrompt: '' } as any);
        (store.addProcess as any).mockClear();

        await expect(executor.execute(newChat('t2'))).rejects.toThrow('sandbox gone');

        expect(store.addProcess).not.toHaveBeenCalled();
    });

    it.each([false, true])('settles an admitted chat without losing early messages or settings (history=%s)', async history => {
        await store.addProcess({
            id: 'queue_t3', type: 'chat', status: 'queued', startTime: new Date(), promptPreview: 'first', fullPrompt: 'first',
            customTitle: 'Renamed before starting',
            metadata: { type: 'chat', queueTaskId: 't3', workspaceId: WORKSPACE_ID, initialTurnPending: true },
            pendingMessages: [{ id: 'early', content: 'next', createdAt: new Date().toISOString() }],
            conversationTurns: history ? [{
                role: 'user', content: 'earlier question', timestamp: new Date(), turnIndex: 0, timeline: [], historical: true,
            }] : [],
        });
        const executor = new CLITaskExecutor(store, {
            dataDir: DATA_DIR,
            runtime: { prepareChatWorkspace: async () => { throw new Error('sandbox unavailable'); } },
        });
        await expect(executor.execute(newChat('t3'))).rejects.toThrow('sandbox unavailable');

        const saved = await store.getProcess('queue_t3');
        expect(saved).toMatchObject({
            status: 'failed', error: 'sandbox unavailable', customTitle: 'Renamed before starting',
            pendingMessages: [{ id: 'early', content: 'next' }],
        });
        expect(saved?.conversationTurns).toHaveLength(history ? 2 : 1);
        expect(saved?.conversationTurns?.at(-1)).toMatchObject({ role: 'user', content: 'Replace the compat adapters', turnIndex: history ? 1 : 0 });
        expect(saved?.metadata?.initialTurnPending).toBeUndefined();
    });
});
