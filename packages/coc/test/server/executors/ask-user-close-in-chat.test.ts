/**
 * A posted ask_user question the user answered by typing in the composer
 * instead of on the card: the next turn is told which questions are open, and
 * the model closes the answered one with ask_user `close`. Closing clears the
 * question (the chat stops needing input) and wakes nothing.
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import type { AIProcess, QueuedTask } from '@plusplusoneplusplus/forge';
import { FollowUpExecutor } from '../../../src/server/executors/follow-up-executor';
import { createMockProcessStore } from '../helpers/mock-process-store';
import { createMockSDKService } from '../../helpers/mock-sdk-service';
import { nestRuntime } from './runtime-options-helper';

vi.mock('fs', async (importOriginal) => {
    const actual = await importOriginal<typeof import('fs')>();
    return {
        ...actual,
        promises: { ...actual.promises, readdir: vi.fn().mockResolvedValue([]), mkdir: vi.fn().mockResolvedValue(undefined) },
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
    OutputFileManager: { saveOutput: vi.fn().mockResolvedValue(undefined) },
}));
import { openAskUserCount } from '../../../src/server/llm-tools/ask-user-resume';

const sdkMocks = createMockSDKService();

function makeOptions() {
    return nestRuntime({
        aiService: sdkMocks.service as any,
        defaultTimeoutMs: 30_000,
        followUpSuggestions: { enabled: false, count: 3 },
        askUser: { enabled: true },
        resolveSkillConfig: vi.fn().mockResolvedValue({}),
        resolveWorkspaceIdForPath: vi.fn().mockResolvedValue('ws-id'),
        resolveAiServiceForProvider: () => sdkMocks.service as any,
    }) as any;
}

const OPEN_QUESTION = {
    batchId: 'b1', questionId: 'q-os', question: 'Which OS should the sandbox run?', type: 'select' as const,
    options: [{ value: 'ubuntu', label: 'Ubuntu' }, { value: 'debian', label: 'Debian' }],
    turnIndex: 1, index: 0, batchSize: 1, detached: true,
};

function waitingProcess(pendingAskUser: AIProcess['pendingAskUser']): AIProcess {
    return {
        id: 'p1', type: 'chat', status: 'completed', startTime: new Date(), promptPreview: 'p',
        metadata: { type: 'chat', workspaceId: 'ws-1', mode: 'ask' },
        pendingAskUser,
        conversationTurns: [
            { role: 'user', content: 'Start a sandbox', timestamp: new Date(), turnIndex: 0, timeline: [] },
            { role: 'assistant', content: 'Which OS?', timestamp: new Date(), turnIndex: 1, timeline: [] },
        ],
    } as AIProcess;
}

describe('closing an ask_user question answered in chat', () => {
    beforeEach(() => {
        sdkMocks.resetAll();
        sdkMocks.mockIsAvailable.mockResolvedValue({ available: true });
    });

    it('tells the turn which questions are open and closes the one the user answered, with no resume turn', async () => {
        const store = createMockProcessStore({ initialProcesses: [waitingProcess([OPEN_QUESTION])] });
        let closeResult: unknown;
        sdkMocks.mockSendMessage.mockImplementation(async (options: any) => {
            expect(options.prompt).toContain('<coc-open-questions>');
            expect(options.prompt).toContain('- q-os: "Which OS should the sandbox run?"');
            const tool = options.tools.find((t: any) => t.name === 'ask_user');
            closeResult = await tool.handler({ close: [{ questionId: 'q-os', answer: 'Ubuntu' }] });
            return { success: true, response: 'Using Ubuntu.', sessionId: 's1' };
        });

        await new FollowUpExecutor(store, makeOptions()).executeFollowUp('p1', 'Ubuntu', undefined, 'ask');

        expect(closeResult).toEqual({
            status: 'closed',
            closed: [{ questionId: 'q-os', question: OPEN_QUESTION.question, answer: 'Ubuntu', reason: 'answered-in-chat' }],
            notFound: [],
        });
        const after = await store.getProcess('p1');
        expect(after?.pendingAskUser).toBeUndefined();
        expect(after?.pendingAskUserAnswer).toBeUndefined();
        expect(openAskUserCount(after!)).toBe(0);
        expect(store.emitProcessEvent).toHaveBeenCalledWith('p1', { type: 'ask-user-cleared' });
        // The block rides the outgoing prompt only; the user's turn stays as typed.
        expect(after?.conversationTurns?.some(turn => turn.content.includes('coc-open-questions'))).toBe(false);
    });

    it('leaves other open questions on the card and shows the next one', async () => {
        const other = { ...OPEN_QUESTION, batchId: 'b2', questionId: 'q-name', question: 'Name it?', type: 'text' as const, options: undefined };
        const store = createMockProcessStore({ initialProcesses: [waitingProcess([OPEN_QUESTION, other])] });
        sdkMocks.mockSendMessage.mockImplementation(async (options: any) => {
            const tool = options.tools.find((t: any) => t.name === 'ask_user');
            await tool.handler({ close: [{ questionId: 'q-os', answer: 'Ubuntu' }] });
            return { success: true, response: 'ok', sessionId: 's1' };
        });

        await new FollowUpExecutor(store, makeOptions()).executeFollowUp('p1', 'Ubuntu', undefined, 'ask');

        const after = await store.getProcess('p1');
        expect(after?.pendingAskUser).toEqual([other]);
        expect(openAskUserCount(after!)).toBe(1);
        expect(store.emitProcessEvent).toHaveBeenCalledWith('p1', { type: 'ask-user', askUser: other });
    });

    it('keeps the question open when the model does not close it', async () => {
        const store = createMockProcessStore({ initialProcesses: [waitingProcess([OPEN_QUESTION])] });
        sdkMocks.mockSendMessage.mockResolvedValue({ success: true, response: 'Something else', sessionId: 's1' });

        await new FollowUpExecutor(store, makeOptions()).executeFollowUp('p1', 'Unrelated question', undefined, 'ask');

        expect((await store.getProcess('p1'))?.pendingAskUser).toEqual([OPEN_QUESTION]);
    });

    it('reaches a project orchestrator chat on copilot, and marks the turn as offering ask_user for steered messages', async () => {
        const orchestrator = waitingProcess([OPEN_QUESTION]);
        orchestrator.metadata = { ...orchestrator.metadata, orchestrator: true, provider: 'copilot' } as AIProcess['metadata'];
        const store = createMockProcessStore({ initialProcesses: [orchestrator] });
        let closeResult: any;
        let offersAskUser: boolean | undefined;
        const executor = new FollowUpExecutor(store, makeOptions());
        sdkMocks.mockSendMessage.mockImplementation(async (options: any) => {
            expect(options.prompt).toContain('<coc-open-questions>');
            offersAskUser = executor.getAskUserHandles('p1')?.offersAskUser;
            const tool = options.tools.find((t: any) => t.name === 'ask_user');
            expect(tool.parameters.properties.close).toBeDefined();
            closeResult = await tool.handler({ close: [{ questionId: 'q-os', answer: 'Ubuntu' }] });
            return { success: true, response: 'ok', sessionId: 's1' };
        });

        await executor.executeFollowUp('p1', 'Something else, but I said Ubuntu earlier', undefined, 'ask');

        expect(closeResult.closed.map((c: any) => c.questionId)).toEqual(['q-os']);
        expect((await store.getProcess('p1'))?.pendingAskUser).toBeUndefined();
        expect(offersAskUser).toBe(true);
    });

    it('adds no open-questions block when nothing is open', async () => {
        const store = createMockProcessStore({ initialProcesses: [waitingProcess(undefined)] });
        sdkMocks.mockSendMessage.mockResolvedValue({ success: true, response: 'ok', sessionId: 's1' });

        await new FollowUpExecutor(store, makeOptions()).executeFollowUp('p1', 'hello', undefined, 'ask');

        expect(sdkMocks.mockSendMessage.mock.calls[0][0].prompt).not.toContain('coc-open-questions');
    });
});
