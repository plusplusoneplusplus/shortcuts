/**
 * What happens after a Ralph iteration, through the real session store.
 * Store failures are covered by coc-native's `ralph_run` replay.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
    orchestrateRalphIteration,
    type OrchestrateRalphIterationDeps,
} from '../../../src/server/ralph/orchestrate';
import { RalphSessionStore } from '@plusplusoneplusplus/coc-native';

// ── Fixtures ─────────────────────────────────────────────────────────────────

const WS = 'ws-test';
const SID = 'sess-orch-iter';
const PROCESS_ID = 'proc-01';
const TASK_ID = 'task-01';

function makeNextResponse(): string {
    return 'Work done.\n\nRALPH_PROGRESS:\nFiles: a.ts\nDecisions: did x\nRemaining: implement filter persistence tests\nRALPH_NEXT';
}

function makeCompleteResponse(): string {
    return 'All done.\n\nRALPH_PROGRESS:\nFiles: b.ts\nDecisions: done\nRemaining: none\nRALPH_COMPLETE';
}

function makeNoSignalResponse(): string {
    return 'Some text without any signal.';
}

function makeDeps(overrides?: Partial<OrchestrateRalphIterationDeps>): OrchestrateRalphIterationDeps {
    return {
        enqueueTask: vi.fn().mockReturnValue('new-task-id'),
        broadcastSessionComplete: vi.fn(),
        workingDirectory: '/work',
        folderPath: '/folder',
        provider: undefined,
        repoId: WS,
        existingPayloadContext: undefined,
        existingTaskConfig: {},
        ...overrides,
    };
}

// ── Tests ─────────────────────────────────────────────────────────────────────

describe('orchestrateRalphIteration — RALPH_NEXT (continue)', () => {
    let dataDir: string;

    beforeEach(async () => {
        dataDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'orch-iter-next-'));
        const store = new RalphSessionStore({ dataDir });
        await store.initSession(WS, SID, { originalGoal: 'Do the goal.', maxIterations: 5 });
    });

    afterEach(async () => {
        await fs.promises.rm(dataDir, { recursive: true, force: true });
    });

    it('enqueues the next iteration when RALPH_NEXT', async () => {
        const deps = makeDeps({ dataDir });
        await orchestrateRalphIteration({
            responseText: makeNextResponse(),
            completedTaskId: TASK_ID,
            processId: PROCESS_ID,
            workspaceId: WS,
            sessionId: SID,
            originalGoal: 'Do the goal.',
            currentIteration: 1,
            maxIterations: 5,
            deps,
        });

        expect(deps.enqueueTask).toHaveBeenCalledTimes(1);
        const enqueuedTask = (deps.enqueueTask as ReturnType<typeof vi.fn>).mock.calls[0][0];
        expect(enqueuedTask.payload.context.ralph.currentIteration).toBe(2);
        expect(enqueuedTask.payload.context.ralph.sessionId).toBe(SID);
        expect(enqueuedTask.continuationOfSessionId).toBe(SID);
    });

    it('merges existingPayloadContext into the next iteration ralph context', async () => {
        const deps = makeDeps({
            dataDir,
            existingPayloadContext: { scheduleId: 'sch-1', scheduleRunId: 'run-1' },
        });
        await orchestrateRalphIteration({
            responseText: makeNextResponse(),
            completedTaskId: TASK_ID,
            processId: PROCESS_ID,
            workspaceId: WS,
            sessionId: SID,
            originalGoal: 'Do the goal.',
            currentIteration: 1,
            maxIterations: 5,
            deps,
        });

        const enqueuedTask = (deps.enqueueTask as ReturnType<typeof vi.fn>).mock.calls[0][0];
        expect(enqueuedTask.payload.context.scheduleId).toBe('sch-1');
    });
});

describe('orchestrateRalphIteration — RALPH_COMPLETE (final-check enqueue)', () => {
    let dataDir: string;

    beforeEach(async () => {
        dataDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'orch-iter-complete-'));
        const store = new RalphSessionStore({ dataDir });
        await store.initSession(WS, SID, { originalGoal: 'Do the goal.', maxIterations: 5 });
    });

    afterEach(async () => {
        await fs.promises.rm(dataDir, { recursive: true, force: true });
    });

    it('enqueues a final-check task on RALPH_COMPLETE', async () => {
        const deps = makeDeps({ dataDir });
        await orchestrateRalphIteration({
            responseText: makeCompleteResponse(),
            completedTaskId: TASK_ID,
            processId: PROCESS_ID,
            workspaceId: WS,
            sessionId: SID,
            originalGoal: 'Do the goal.',
            currentIteration: 3,
            maxIterations: 5,
            deps,
        });

        expect(deps.enqueueTask).toHaveBeenCalledTimes(1);
        const enqueuedTask = (deps.enqueueTask as ReturnType<typeof vi.fn>).mock.calls[0][0];
        expect(enqueuedTask.displayName).toContain('final check');
        expect(enqueuedTask.payload.context.ralph.finalCheck).toBeDefined();
    });
});

describe('orchestrateRalphIteration — cap reached (no RALPH_NEXT, not RALPH_COMPLETE)', () => {
    let dataDir: string;

    beforeEach(async () => {
        dataDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'orch-iter-cap-'));
        const store = new RalphSessionStore({ dataDir });
        await store.initSession(WS, SID, { originalGoal: 'Do the goal.', maxIterations: 3 });
    });

    afterEach(async () => {
        await fs.promises.rm(dataDir, { recursive: true, force: true });
    });

    it('broadcasts session-complete with reason "cap" when cap is reached', async () => {
        const deps = makeDeps({ dataDir });
        await orchestrateRalphIteration({
            responseText: makeNextResponse(), // RALPH_NEXT, but at cap
            completedTaskId: TASK_ID,
            processId: PROCESS_ID,
            workspaceId: WS,
            sessionId: SID,
            originalGoal: 'Do the goal.',
            currentIteration: 3,
            maxIterations: 3,
            deps,
        });

        // At maxIterations, RALPH_NEXT becomes a cap-reached terminal
        expect(deps.broadcastSessionComplete).toHaveBeenCalledWith(
            expect.objectContaining({ reason: 'cap' }),
        );
        expect(deps.enqueueTask).not.toHaveBeenCalled();
    });
});

// ── Live cap (session.json) overrides the stale task-payload cap ─────────────

describe('orchestrateRalphIteration — durable terminal outcomes', () => {
    let dataDir: string;
    let store: RalphSessionStore;
    beforeEach(async () => {
        dataDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'orch-iter-terminal-'));
        store = new RalphSessionStore({ dataDir });
        await store.initSession(WS, SID, { originalGoal: 'Do the goal.', maxIterations: 5 });
    });
    afterEach(async () => {
        vi.restoreAllMocks();
        await fs.promises.rm(dataDir, { recursive: true, force: true });
    });
    function run(responseText: string, deps: OrchestrateRalphIterationDeps, currentIteration = 2) {
        return orchestrateRalphIteration({ responseText, completedTaskId: TASK_ID, processId: PROCESS_ID,
            workspaceId: WS, sessionId: SID, originalGoal: 'Do the goal.', currentIteration, maxIterations: 5, deps });
    }

    it.each([
        ['next admission', makeNextResponse(), 2, 'iteration-enqueue-failed'],
        ['check admission', makeCompleteResponse(), 2, 'final-check-enqueue-failed'],
        ['cap', makeNextResponse(), 5, 'cap'],
        ['missing signal', makeNoSignalResponse(), 2, 'no-signal'],
    ])('persists %s before publication and replays without admitting more work', async (_, response, iteration, reason) => {
        const deps = makeDeps({ dataDir, enqueueTask: vi.fn(() => { throw new Error('queue full'); }),
            broadcastSessionComplete: vi.fn(() => { throw new Error('publication interrupted'); }) });
        await expect(run(response, deps, iteration)).rejects.toThrow('publication interrupted');
        const record = await new RalphSessionStore({ dataDir }).readSessionRecord(WS, SID);
        expect(record?.completion).toMatchObject({ reason, processId: PROCESS_ID, totalIterations: iteration,
            completedAt: expect.any(String) });
        const replay = makeDeps({ dataDir });
        // A conflicting response cannot grant a fresh admission on replay.
        await run(makeCompleteResponse(), replay, iteration);
        expect(replay.enqueueTask).not.toHaveBeenCalled();
        expect(replay.broadcastSessionComplete).toHaveBeenCalledWith({ workspaceId: WS, sessionId: SID,
            processId: PROCESS_ID, reason, totalIterations: iteration });
        expect((await store.readSessionRecord(WS, SID))?.completion).toEqual(record?.completion);
    });

    it('rejects a mis-scoped completion record without publishing or queueing work', async () => {
        await store.updateSessionRecord(WS, SID, record => ({ ...record!, workspaceId: 'other-workspace',
            completion: { reason: 'signal', processId: 'other-process', totalIterations: 2,
                completedAt: new Date().toISOString() } }));
        const deps = makeDeps({ dataDir });
        await expect(run(makeNextResponse(), deps)).rejects.toThrow('does not belong to workspace');
        expect(deps.enqueueTask).not.toHaveBeenCalled();
        expect(deps.broadcastSessionComplete).not.toHaveBeenCalled();
    });

    it('records NO_SIGNAL independently when iteration metadata fails', async () => {
        // A folder in the journal's place makes the write fail.
        await fs.promises.rm(store.getProgressPath(WS, SID));
        await fs.promises.mkdir(store.getProgressPath(WS, SID));
        const deps = makeDeps({ dataDir });
        await run(makeNoSignalResponse(), deps);
        const record = await store.readSessionRecord(WS, SID);
        expect(record?.phase).toBe('executing');
        expect(record?.terminalReason).toBeUndefined();
        expect(record?.completion?.reason).toBe('no-signal');
        expect(deps.broadcastSessionComplete).toHaveBeenCalledWith(expect.objectContaining({ reason: 'no-signal' }));
    });

    it.each([makeNextResponse(), makeCompleteResponse()])('continuing work has no terminal marker: %s', async response => {
        const deps = makeDeps({ dataDir });
        await run(response, deps);
        expect(deps.enqueueTask).toHaveBeenCalledOnce();
        expect(deps.broadcastSessionComplete).not.toHaveBeenCalled();
        expect((await store.readSessionRecord(WS, SID))?.completion).toBeUndefined();
    });
});
