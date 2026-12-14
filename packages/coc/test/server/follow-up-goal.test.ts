/**
 * `/goal` follow-ups: the turn runs rounds in the same session until the
 * chat's own model (asked through a separate one-shot call) says the goal is
 * met, and the rounds settle as one assistant turn with 'goal-check' items.
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';

// ============================================================================
// Module mocks (same shape as follow-up-turn-order-race.test.ts)
// ============================================================================

vi.mock('fs', async (importOriginal) => {
    const actual = await importOriginal<typeof import('fs')>();
    return {
        ...actual,
        existsSync: vi.fn(actual.existsSync),
        readFileSync: vi.fn(actual.readFileSync),
        mkdirSync: vi.fn(),
    };
});

import type { AIProcess } from '@plusplusoneplusplus/forge';
import { createMockSDKService } from '../helpers/mock-sdk-service';
import { createMockProcessStore, createCompletedProcessWithSession } from '../helpers/mock-process-store';

const sdkMocks = createMockSDKService();

vi.mock('@plusplusoneplusplus/coc-agent-sdk', async (importOriginal) => {
    const actual = await importOriginal<typeof import('@plusplusoneplusplus/coc-agent-sdk')>();
    return {
        ...actual,
        sdkServiceRegistry: { getOrThrow: () => sdkMocks.service },
    };
});

vi.mock('../../src/server/queue/image-blob-store', async (importOriginal) => {
    const actual = await importOriginal<typeof import('../../src/server/queue/image-blob-store')>();
    return {
        ...actual,
        ImageBlobStore: {
            loadImages: vi.fn().mockResolvedValue([]),
            saveImages: vi.fn(),
            deleteImages: vi.fn(),
            getBlobsDir: vi.fn(),
        },
    };
});

import { CLITaskExecutor } from '../../src/server/queue/queue-executor-bridge';

// Helper: simulate what the POST /message handler does — pre-persist the user turn
function addUserTurn(proc: AIProcess, content: string): AIProcess {
    const turns = proc.conversationTurns ?? [];
    const turnIndex = turns.length;
    turns.push({
        role: 'user' as const,
        content,
        timestamp: new Date(),
        turnIndex,
        timeline: [],
    });
    proc.conversationTurns = turns;
    return proc;
}

// ============================================================================
// Tests
// ============================================================================

const CHECK_MARKER = 'You check whether an AI coding agent has met a goal';

describe('Follow-up /goal loop', () => {
    let store: ReturnType<typeof createMockProcessStore>;

    beforeEach(() => {
        store = createMockProcessStore();
        sdkMocks.resetAll();
    });

    it('continues until met and settles one assistant turn with goal checks', async () => {
        const proc = createCompletedProcessWithSession('proc-goal-1', 'sess-1');
        addUserTurn(proc, '/goal tests pass');
        await store.addProcess(proc);

        const verdicts = ['{"verdict":"not_met","reason":"tests not run"}', '{"verdict":"met","reason":"12 passed"}'];
        const workPrompts: string[] = [];
        let workRound = 0;
        sdkMocks.mockSendMessage.mockImplementation(async (opts: { prompt: string }) => {
            if (opts.prompt.includes(CHECK_MARKER)) {
                return { success: true, response: verdicts.shift(), sessionId: 'check' };
            }
            workPrompts.push(opts.prompt);
            workRound++;
            return { success: true, response: `Round ${workRound} reply`, sessionId: 'sess-1' };
        });

        const executor = new CLITaskExecutor(store);
        await executor.executeFollowUp('proc-goal-1', '/goal tests pass');

        expect(workPrompts).toHaveLength(2);
        expect(workPrompts[0]).toContain('Goal mode:');
        expect(workPrompts[0]).not.toContain('/goal');
        expect(workPrompts[1]).toContain('not met yet: tests not run');

        const turns = store.processes.get('proc-goal-1')?.conversationTurns ?? [];
        expect(turns).toHaveLength(4);
        const assistant = turns[3];
        expect(assistant.role).toBe('assistant');
        expect(assistant.content).toBe('Round 1 reply\n\nRound 2 reply');
        const checks = (assistant.timeline ?? []).filter(item => item.type === 'goal-check').map(item => item.goalCheck);
        expect(checks).toEqual([
            { id: 'goal-1', round: 1, phase: 'not_met', reason: 'tests not run' },
            { id: 'goal-2', round: 2, phase: 'met', reason: '12 passed' },
        ]);
        expect(store.emitProcessEvent).toHaveBeenCalledWith('proc-goal-1', expect.objectContaining({
            type: 'goal-check',
            goalCheck: expect.objectContaining({ phase: 'met' }),
        }));
    });

    it('sends a plain message once, with no goal checks', async () => {
        const proc = createCompletedProcessWithSession('proc-goal-2', 'sess-2');
        addUserTurn(proc, 'what is a goal?');
        await store.addProcess(proc);
        sdkMocks.mockSendMessage.mockImplementation(async () => ({ success: true, response: 'Reply', sessionId: 'sess-2' }));

        const executor = new CLITaskExecutor(store);
        await executor.executeFollowUp('proc-goal-2', 'what is a goal?');

        expect(sdkMocks.mockSendMessage).toHaveBeenCalledTimes(1);
        const assistant = store.processes.get('proc-goal-2')?.conversationTurns?.[3];
        expect((assistant?.timeline ?? []).some(item => item.type === 'goal-check')).toBe(false);
    });
});
