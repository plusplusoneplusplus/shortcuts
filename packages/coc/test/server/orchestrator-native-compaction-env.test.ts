/**
 * A project chat on Claude runs on a pinned, live Claude process. The live
 * session is reused only while its environment is unchanged, so the first
 * turn must send the same native auto-compact environment
 * (`CLAUDE_AUTOCOMPACT_PCT_OVERRIDE`) as the follow-ups; otherwise the chat
 * respawns its Claude process once after the first turn.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

import type { QueuedTask } from '@plusplusoneplusplus/forge';
import { CLITaskExecutor } from '../../src/server/queue/queue-executor-bridge';
import { createMockSDKService } from '../helpers/mock-sdk-service';
import { createMockProcessStore } from './helpers/mock-process-store';
import { resetClaudeContextWindowCache } from '../../src/server/processes/auto-compact';
import { BrowserToolStateStore } from '../../src/server/llm-tools/browser-tools';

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

    // With browser control on, the orchestrator bundle has no `browser` tool,
    // so the first turn adds the browser-only context, which also builds the
    // project tools. They were registered twice on the first turn only, so the
    // live Claude process saw a new tool list on the follow-up and restarted.
    it('registers each tool once with browser control on, and the same tools on the follow-up', async () => {
        mockSendMessage.mockImplementation(async (options: any) => {
            options?.onSessionCreated?.('claude-session-1');
            return { success: true, response: 'All quiet.', sessionId: 'claude-session-1' };
        });
        const executor = new CLITaskExecutor(store, {
            provider: 'claude',
            runtime: {
                getBrowserControlRuntime: () => ({ getEnabled: () => true, execute: vi.fn().mockResolvedValue({}) }),
                getBrowserToolState: () => new BrowserToolStateStore('.'),
            } as any,
        });
        await executor.execute(projectChatTask());
        await store.updateProcess('queue_orch-1', { status: 'completed' });
        await executor.executeFollowUp('queue_orch-1', 'And now?');

        const [first, second] = mockSendMessage.mock.calls.map(call => (call[0].tools ?? []).map((tool: any) => tool.name).sort());
        expect(first).toContain('request_decision');
        expect(new Set(first).size).toBe(first.length);
        expect(second).toEqual(first);
    });

    describe('when Claude reports a larger window than the guess', () => {
        let dataDir: string;
        beforeEach(() => {
            dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-claude-window-'));
            resetClaudeContextWindowCache();
        });
        afterEach(() => {
            resetClaudeContextWindowCache();
            fs.rmSync(dataDir, { recursive: true, force: true });
        });

        it('remembers the reported window, so the next chat starts with the follow-up environment', async () => {
            mockSendMessage.mockImplementation(async (options: any) => {
                options?.onSessionCreated?.('claude-session-1');
                return {
                    success: true, response: 'All quiet.', sessionId: 'claude-session-1',
                    tokenUsage: { inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 15, turnCount: 1, tokenLimit: 1_000_000, currentTokens: 20_000 },
                };
            });
            const runChat = async () => {
                const chatStore = createMockProcessStore();
                const executor = new CLITaskExecutor(chatStore, { provider: 'claude', dataDir });
                await executor.execute(projectChatTask());
                await chatStore.updateProcess('queue_orch-1', { tokenLimit: 1_000_000, status: 'completed' });
                await executor.executeFollowUp('queue_orch-1', 'And now?');
                return mockSendMessage.mock.calls.slice(-2).map(call => call[0].environmentVariables);
            };

            // The very first chat can only guess 200K; its follow-up learns 1M.
            const [firstGuess, firstFollowUp] = await runChat();
            expect(firstGuess?.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE).toBe('50');
            expect(firstFollowUp?.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE).toBe('10');

            // A restart forgets memory but not the file.
            resetClaudeContextWindowCache();
            const [turn, followUp] = await runChat();
            expect(turn?.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE).toBe('10');
            expect(turn).toEqual(followUp);
        });

        it("never stores a window another provider's turn left on the chat", async () => {
            // The chat's last turn ran on Copilot and left its window; this
            // Claude turn reports none, so nothing is learned about Claude.
            mockSendMessage.mockResolvedValue({ success: true, response: 'ok', sessionId: 's' });
            const executor = new CLITaskExecutor(store, { provider: 'claude', dataDir });
            await executor.execute(projectChatTask());
            await store.updateProcess('queue_orch-1', { tokenLimit: 922_000, status: 'completed' });
            await executor.executeFollowUp('queue_orch-1', 'And now?');
            expect(fs.existsSync(path.join(dataDir, 'claude-context-windows.json'))).toBe(false);

            resetClaudeContextWindowCache();
            await new CLITaskExecutor(createMockProcessStore(), { provider: 'claude', dataDir }).execute(projectChatTask());
            expect(mockSendMessage.mock.calls.at(-1)![0].environmentVariables?.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE).toBe('50');
        });

        it('ignores a damaged window file', async () => {
            fs.writeFileSync(path.join(dataDir, 'claude-context-windows.json'), '{not json');
            mockSendMessage.mockResolvedValue({ success: true, response: 'ok', sessionId: 's' });
            await new CLITaskExecutor(store, { provider: 'claude', dataDir }).execute(projectChatTask());
            expect(mockSendMessage.mock.calls[0][0].environmentVariables?.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE).toBe('50');
        });
    });
});
