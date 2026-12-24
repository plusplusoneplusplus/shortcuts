/**
 * Unit tests for orchestrateFinalCheck (AC-03, AC-04, AC-05), on a real session store.
 * Failed saves are covered by coc-native's `ralph_run` replay.
 */

import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { RalphSessionStore } from '@plusplusoneplusplus/coc-native';
import { orchestrateFinalCheck, type OrchestrateFinalCheckDeps } from '../../../src/server/ralph/orchestrate';
import type { RalphSessionRecord } from '../../../src/server/ralph/types';

// ── Shared test fixtures ──────────────────────────────────────────────────────

const SESSION_ID = 'sess-01';
const WORKSPACE_ID = 'ws-01';
const PROCESS_ID = 'proc-01';
const TASK_ID = 'task-01';
const LOOP_INDEX = 1;
const SOURCE_ITERATION = 4;
const CHECK_INDEX = 1;
const NOW = '2026-01-01T00:00:00.000Z';

const MARKER = 'RALPH_FINAL_CHECK_RESULT';

function makeCleanResponse(): string {
    return `RALPH_FINAL_CHECK_RESULT\n\`\`\`json\n${JSON.stringify({
        marker: MARKER,
        hasGaps: false,
        summary: 'All acceptance criteria are satisfied.',
        gaps: [],
    }, null, 2)}\n\`\`\``;
}

function makeGapsResponse(gapFixGoal?: string): string {
    const obj: Record<string, unknown> = {
        marker: MARKER,
        hasGaps: true,
        summary: 'Two gaps found.',
        gaps: [
            { id: 'GAP-01', title: 'Missing test', evidence: 'No test run.', recommendedAction: 'Run tests.' },
        ],
    };
    if (gapFixGoal !== undefined) obj.gapFixGoal = gapFixGoal;
    return `RALPH_FINAL_CHECK_RESULT\n\`\`\`json\n${JSON.stringify(obj, null, 2)}\n\`\`\``;
}

function makeSession(overrides?: Partial<RalphSessionRecord>): RalphSessionRecord {
    return {
        sessionId: SESSION_ID,
        workspaceId: WORKSPACE_ID,
        originalGoal: 'Do the thing.',
        maxIterations: 20,
        currentIteration: SOURCE_ITERATION,
        phase: 'complete',
        terminalReason: 'RALPH_COMPLETE',
        startedAt: '2026-01-01T00:00:00.000Z',
        iterations: [],
        ...overrides,
    };
}

let dataDir: string;
let store: RalphSessionStore;

beforeEach(async () => {
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'orch-final-check-'));
    store = new RalphSessionStore({ dataDir });
    await seed();
});

afterEach(() => {
    fs.rmSync(dataDir, { recursive: true, force: true });
});

const seed = (overrides?: Partial<RalphSessionRecord>) =>
    store.updateSessionRecord(WORKSPACE_ID, SESSION_ID, () => makeSession(overrides));

const saved = async () => (await store.readSessionRecord(WORKSPACE_ID, SESSION_ID))!;

const savedCheck = async (checkIndex = CHECK_INDEX) =>
    (await saved()).finalChecks?.find(check => check.checkIndex === checkIndex);

function makeDeps(overrides?: Partial<OrchestrateFinalCheckDeps>): OrchestrateFinalCheckDeps {
    return {
        dataDir,
        enqueueTask: vi.fn().mockReturnValue('new-task-id'),
        broadcastSessionComplete: vi.fn(),
        maxGapFixLoops: 3,
        ...overrides,
    };
}

function makeInput(responseText: string, deps: OrchestrateFinalCheckDeps) {
    return {
        workspaceId: WORKSPACE_ID,
        sessionId: SESSION_ID,
        checkIndex: CHECK_INDEX,
        loopIndex: LOOP_INDEX,
        sourceIteration: SOURCE_ITERATION,
        taskId: TASK_ID,
        processId: PROCESS_ID,
        responseText,
        deps,
    };
}

// ── Tests ─────────────────────────────────────────────────────────────────────

describe('orchestrateFinalCheck', () => {

    describe('gaps result below cap', () => {
        it('calls startNewLoop with a gap-focused goal', async () => {
            const deps = makeDeps();
            const gapFixGoal = 'Fix only the listed gaps.';
            await orchestrateFinalCheck(makeInput(makeGapsResponse(gapFixGoal), deps));

            const { loops, maxIterations } = await saved();
            expect(loops?.at(-1)).toMatchObject({ goal: gapFixGoal, startIteration: SOURCE_ITERATION + 1 });
            expect(maxIterations).toBeGreaterThan(20);
        });

        it('preserves an explicit Claude effort selection for gap-fix iterations', async () => {
            const deps = makeDeps({
                provider: 'claude',
                existingTaskConfig: {
                    model: 'opus',
                    reasoningEffort: 'medium',
                    afterEffortTier: 'medium',
                },
            });

            await orchestrateFinalCheck(makeInput(makeGapsResponse('Fix it.'), deps));

            const enqueuedTask = (deps.enqueueTask as Mock).mock.calls[0][0];
            expect(enqueuedTask.payload.provider).toBe('claude');
            expect(enqueuedTask.config).toEqual({
                model: 'opus',
                reasoningEffort: 'medium',
                afterEffortTier: 'medium',
            });
        });
    });

    describe('unparseable response — repair turn', () => {
        it('requests a repair turn and does not end the session', async () => {
            const requestRepairTurn = vi.fn().mockReturnValue(true);
            const deps = makeDeps({ requestRepairTurn });
            await orchestrateFinalCheck(makeInput('This is not a valid response', deps));

            expect(requestRepairTurn).toHaveBeenCalledWith(
                expect.stringContaining('RALPH_FINAL_CHECK_RESULT'),
            );
            expect(deps.broadcastSessionComplete).not.toHaveBeenCalled();
            expect(deps.enqueueTask).not.toHaveBeenCalled();
            expect(await savedCheck()).toMatchObject({ status: 'running', repairAttempted: true });
        });
    });
});


describe('durable whole-session final-check publication', () => {
    it.each([
        ['clean', 'signal'], ['cap', 'cap'], ['parse failure', 'final-check-failed'],
        ['repair rejection', 'final-check-failed'],
        ['gap start failure', 'final-check-gap-loop-start-failed'],
        ['gap enqueue failure', 'final-check-gap-enqueue-failed'],
    ])('saves the %s outcome before publishing it', async (scenario, reason) => {
        const publishedAfter: string[] = [];
        const deps = makeDeps({
            maxGapFixLoops: scenario === 'cap' ? 0 : 3,
            broadcastSessionComplete: vi.fn(() => {
                publishedAfter.push(fs.readFileSync(path.join(store.getSessionDir(WORKSPACE_ID, SESSION_ID), 'session.json'), 'utf8'));
            }),
        });
        if (scenario === 'parse failure') {
            await seed({
                finalChecks: [{ checkIndex: 1, loopIndex: 1, sourceIteration: SOURCE_ITERATION,
                    startedAt: NOW, status: 'running', repairAttempted: true }],
            });
        }
        if (scenario === 'gap start failure') await seed({ phase: 'executing' });
        if (scenario === 'gap enqueue failure') (deps.enqueueTask as Mock).mockImplementation(() => { throw new Error('cannot enqueue'); });
        const response = scenario === 'clean' ? makeCleanResponse()
            : ['parse failure', 'repair rejection'].includes(scenario) ? 'missing result' : makeGapsResponse('Fix it.');
        await orchestrateFinalCheck(makeInput(response, deps));
        expect(publishedAfter).toHaveLength(1);
        expect(JSON.parse(publishedAfter[0]).completion).toEqual({
            reason, processId: PROCESS_ID, totalIterations: SOURCE_ITERATION, completedAt: expect.any(String),
        });
        expect(deps.broadcastSessionComplete).toHaveBeenCalledWith({
            workspaceId: WORKSPACE_ID, sessionId: SESSION_ID, reason, processId: PROCESS_ID, totalIterations: SOURCE_ITERATION,
        });
    });

    it.each(['gap loop', 'repair'])('does not record a terminal outcome for a continuing %s', async scenario => {
        const deps = makeDeps({ requestRepairTurn: vi.fn().mockReturnValue(true) });
        await orchestrateFinalCheck(makeInput(scenario === 'repair' ? 'missing result' : makeGapsResponse('Fix it.'), deps));
        expect((await saved()).completion).toBeUndefined();
        expect(deps.broadcastSessionComplete).not.toHaveBeenCalled();
    });

    it('replays a stored terminal outcome without admitting another gap loop or repair', async () => {
        await seed({ completion: {
            reason: 'final-check-failed', processId: 'original-check', totalIterations: 2, completedAt: NOW,
        } });
        const before = await saved();
        const deps = makeDeps({ requestRepairTurn: vi.fn() });
        await orchestrateFinalCheck(makeInput(makeGapsResponse('Fix it.'), deps));
        expect(await saved()).toEqual(before);
        expect(deps.requestRepairTurn).not.toHaveBeenCalled();
        expect(deps.enqueueTask).not.toHaveBeenCalled();
        expect(deps.broadcastSessionComplete).toHaveBeenCalledWith(expect.objectContaining({
            reason: 'final-check-failed', processId: 'original-check', totalIterations: 2,
        }));
    });
});
