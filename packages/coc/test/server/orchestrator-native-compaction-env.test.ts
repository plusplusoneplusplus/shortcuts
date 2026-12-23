/**
 * A project chat on Claude runs on a pinned, live Claude process. The live
 * session is reused only while its environment is unchanged, so the first
 * turn must send the same native auto-compact environment
 * (`CLAUDE_AUTOCOMPACT_PCT_OVERRIDE`) as the follow-ups; otherwise the chat
 * respawns its Claude process once after the first turn.
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';

import type { QueuedTask } from '@plusplusoneplusplus/forge';
import { CLITaskExecutor } from '../../src/server/queue/queue-executor-bridge';
import { createMockSDKService } from '../helpers/mock-sdk-service';
import { createMockProcessStore } from './helpers/mock-process-store';

const sdkMocks = createMockSDKService();
const { mockSendMessage, mockIsAvailable } = sdkMocks;

vi.mock('../../src/agents', async (importOriginal) => {
    const actual = await importOriginal<typeof import('../../src/agents')>();
    return {
        ...actual,
        sdkServiceRegistry: { getOrThrow: () => sdkMocks.service },
    };
});

function projectChatTask(model?: string): QueuedTask {
    return {
        id: 'orch-1',
        repoId: 'group-p',
        type: 'chat',
        priority: 'normal',
        status: 'running',
        createdAt: Date.now(),
        payload: {
            kind: 'chat',
            mode: 'ask',
            prompt: 'What is running?',
            provider: 'claude',
            workspaceId: 'group-p',
            context: { orchestrator: true },
        },
        config: model ? { model } : {},
        displayName: 'What is running?',
    } as unknown as QueuedTask;
}

describe('project chat native compaction environment', () => {
    let store: ReturnType<typeof createMockProcessStore>;

    beforeEach(() => {
        store = createMockProcessStore();
        mockSendMessage.mockReset();
        mockIsAvailable.mockReset();
        mockIsAvailable.mockResolvedValue({ available: true });
    });

    it.each([
        ['the provider default model', undefined, 200_000, '50'],
        ['a 1M-context model', 'sonnet[1m]', 1_000_000, '10'],
    ])('sends the same environment on the first turn and the follow-up (%s)', async (_label, model, reportedWindow, percent) => {
        mockSendMessage.mockImplementation(async (options: any) => {
            options?.onSessionCreated?.('claude-session-1');
            // Claude reports its window with the turn's usage.
            options?.onTokenUsage?.({ tokenLimit: reportedWindow, currentTokens: 20_000 });
            return {
                success: true, response: 'All quiet.', sessionId: 'claude-session-1',
                tokenUsage: { inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 15, turnCount: 1, tokenLimit: reportedWindow, currentTokens: 20_000 },
            };
        });
        const executor = new CLITaskExecutor(store, { provider: 'claude' });

        await executor.execute(projectChatTask(model));
        const processId = 'queue_orch-1';
        const stored = await store.getProcess(processId);
        expect(stored?.metadata?.orchestrator).toBe(true);
        // The usage report is what a follow-up compacts against.
        await store.updateProcess(processId, { tokenLimit: reportedWindow, status: 'completed' });

        await executor.executeFollowUp(processId, 'And now?');

        expect(mockSendMessage).toHaveBeenCalledTimes(2);
        const [first, second] = mockSendMessage.mock.calls.map(call => call[0]);
        expect(first.pinWarm).toBe(true);
        expect(first.environmentVariables?.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE).toBe(percent);
        expect(first.environmentVariables).toEqual(second.environmentVariables);
    });
});
