/**
 * ExecutorRegistry.getAskUserHandles — cross-executor lookup
 *
 * Ask-user questions can be raised on an ask-mode initial turn, an autopilot
 * initial turn, or any follow-up turn, each owned by a different executor. So
 * getAskUserHandles must search all three. This keeps
 * POST /api/processes/:id/ask-user-response returning 200 instead of 404.
 */

import { describe, it, expect, vi } from 'vitest';
import { ExecutorRegistry } from '../../../src/server/executors/executor-registry';
import { createMockProcessStore } from '../helpers/mock-process-store';
import { createMockSDKService } from '../../helpers/mock-sdk-service';

// ============================================================================
// Mocks
// ============================================================================

vi.mock('fs', async (importOriginal) => {
    const actual = await importOriginal<typeof import('fs')>();
    return {
        ...actual,
        existsSync: vi.fn().mockReturnValue(false),
        promises: {
            ...actual.promises,
            readdir: vi.fn().mockResolvedValue([]),
        },
    };
});

vi.mock('../../../src/server/executors/image-store', () => ({
    saveImagesToTempFiles: vi.fn().mockReturnValue({ tempDir: undefined, attachments: [] }),
    cleanupTempDir: vi.fn(),
    rehydrateImagesIfNeeded: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('@plusplusoneplusplus/coc-native', async (importOriginal) => ({
    ...await importOriginal<typeof import('@plusplusoneplusplus/coc-native')>(),
    resolveTaskRoot: vi.fn().mockReturnValue({ absolutePath: '/tasks-root' }),
}));

vi.mock('../../../src/server/processes/output-file-manager', () => ({
    OutputFileManager: {
        saveOutput: vi.fn().mockResolvedValue(undefined),
    },
}));

// ============================================================================
// Helpers
// ============================================================================

const sdkMocks = createMockSDKService();

function createRegistry() {
    const store = createMockProcessStore();
    const registry = new ExecutorRegistry(store, {
        approvePermissions: true,
        aiService: sdkMocks.service as any,
        dataDir: '/data',
        defaultTimeoutMs: 30_000,
        followUpSuggestions: { enabled: false, count: 3 },
        resolveSkillConfig: vi.fn().mockResolvedValue({}),
        resolveWorkspaceIdForPath: vi.fn().mockResolvedValue('ws-1'),
        onTitleNeeded: vi.fn(),
        runtime: { getWsServer: () => undefined },
    });
    return { store, registry };
}

const fakeHandles = {
    answerQuestion: vi.fn(() => true),
    skipQuestion: vi.fn(() => true),
    answerQuestions: vi.fn(() => true),
    cancelAll: vi.fn(),
    hasPending: vi.fn(() => true),
};

// ============================================================================
// Tests
// ============================================================================

describe('ExecutorRegistry.getAskUserHandles', () => {
    it('returns handles from chatExecutor when question lives there', () => {
        const { registry } = createRegistry();
        vi.spyOn((registry as any).chatExecutor, 'getAskUserHandles').mockReturnValue(fakeHandles);
        vi.spyOn((registry as any).followUpExecutor, 'getAskUserHandles').mockReturnValue(undefined);

        expect(registry.getAskUserHandles('queue_task-1')).toBe(fakeHandles);
        expect((registry as any).followUpExecutor.getAskUserHandles).not.toHaveBeenCalled();
    });

    it('returns handles from followUpExecutor when question lives there (regression: second turn)', () => {
        const { registry } = createRegistry();
        vi.spyOn((registry as any).chatExecutor, 'getAskUserHandles').mockReturnValue(undefined);
        vi.spyOn((registry as any).followUpExecutor, 'getAskUserHandles').mockReturnValue(fakeHandles);

        // Before the fix this returned undefined, causing 404 on /ask-user-response
        expect(registry.getAskUserHandles('queue_task-3')).toBe(fakeHandles);
    });

    it('returns handles from autopilotExecutor when question lives there', () => {
        const { registry } = createRegistry();
        vi.spyOn((registry as any).chatExecutor, 'getAskUserHandles').mockReturnValue(undefined);
        vi.spyOn((registry as any).followUpExecutor, 'getAskUserHandles').mockReturnValue(undefined);
        vi.spyOn((registry as any).autopilotExecutor, 'getAskUserHandles').mockReturnValue(fakeHandles);

        // Autopilot initial turns now register ask_user too; without this
        // fallback the answer route 404s and the question hangs.
        expect(registry.getAskUserHandles('queue_task-auto')).toBe(fakeHandles);
    });

    it('returns undefined when no executor has a handle', () => {
        const { registry } = createRegistry();
        vi.spyOn((registry as any).chatExecutor, 'getAskUserHandles').mockReturnValue(undefined);
        vi.spyOn((registry as any).followUpExecutor, 'getAskUserHandles').mockReturnValue(undefined);
        vi.spyOn((registry as any).autopilotExecutor, 'getAskUserHandles').mockReturnValue(undefined);

        expect(registry.getAskUserHandles('queue_task-none')).toBeUndefined();
    });
});
