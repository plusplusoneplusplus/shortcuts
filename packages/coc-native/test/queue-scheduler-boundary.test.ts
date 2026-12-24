/**
 * N-API boundary tests for the task queue scheduler's decisions.
 *
 * Decision parity with the TypeScript it replaced is pinned by
 * `rust/core/tests/queue_scheduler.rs` over `golden.json`; forge's
 * `task-queue-scheduler-parity.test.ts` replays the scenarios end to end.
 * The decisions are only reachable through the stored order, so here every
 * recorded decision's queue, running tasks and context are loaded into a
 * `NativeTaskQueueState` and decided there: camelCase fields, absent
 * optionals, keys mapped back to indexes, `undefined` for no answer.
 */

import * as fs from 'fs';
import * as path from 'path';
import { describe, expect, it } from 'vitest';

import {
    NativeTaskQueueState,
    type NativeQueueDelayScope,
    type NativeQueueSchedulerEntry,
    type NativeQueueStateSnapshot,
} from '../src/queue-state';

type Entry = NativeQueueSchedulerEntry & { predecessorStatus?: string };
interface Delay { minutes?: number; lastEndAt?: number }
interface PickContext {
    busyProcessIds: string[];
    pausedRepos: string[];
    repoGates: [string, string][];
    autopilotPaused: boolean;
    allDelay: Delay;
    autopilotDelay: Delay;
}

const golden = JSON.parse(fs.readFileSync(
    path.join(__dirname, '..', 'rust', 'core', 'tests', 'fixtures', 'queue_scheduler', 'golden.json'),
    'utf8',
));
const decisions = golden.decisions;
const answer = (index: number | null) => (index === null ? undefined : index);

/** A state holding `snapshot` fields over a fresh state's. */
function stateWith(snapshot: Partial<NativeQueueStateSnapshot> = {}): NativeTaskQueueState {
    const state = new NativeTaskQueueState();
    state.restore({ ...state.snapshot(), ...snapshot });
    return state;
}

/**
 * Load `queue` into the stored order, which derives each waiting task's
 * predecessor status: a queued predecessor gets the status its successors
 * recorded (`queued` otherwise), and one that is not queued is put in the
 * running set with it. Returns a key's queue index.
 */
function load(state: NativeTaskQueueState, queue: Entry[]): (key: number | undefined) => number | undefined {
    const recorded = new Map<string, string>();
    for (const { predecessorId, predecessorStatus } of queue) {
        if (predecessorId && predecessorStatus !== undefined) recorded.set(predecessorId, predecessorStatus);
    }
    const queued = new Set<string>();
    for (const { predecessorStatus: _status, ...entry } of queue) {
        state.pushQueued(entry, entry.marker ? undefined : recorded.get(entry.id) ?? 'queued');
        if (!entry.marker) queued.add(entry.id);
    }
    for (const [id, status] of recorded) if (!queued.has(id)) state.setRunning({ id }, status);
    return key => (key === undefined ? undefined : state.queuedKeys().indexOf(key));
}

describe('queue scheduler', () => {
    it('places tasks where the TypeScript placed them', () => {
        expect(decisions.insert.length).toBeGreaterThan(0);
        for (const c of decisions.insert) {
            const state = stateWith();
            const indexOf = load(state, c.queue);
            const { predecessorStatus: _status, ...task } = c.task as Entry;
            expect(indexOf(state.insertQueued(task, 'queued', c.route)), JSON.stringify(c)).toBe(c.index);
        }
    });

    it('picks the item the TypeScript picked', () => {
        expect(decisions.pick.length).toBeGreaterThan(0);
        for (const c of decisions.pick) {
            const ctx = c.ctx as PickContext;
            const state = stateWith({
                runningProcessIds: ctx.busyProcessIds,
                pausedRepos: ctx.pausedRepos,
                autopilotPaused: ctx.autopilotPaused,
                allDelayMinutes: ctx.allDelay.minutes,
                allLastEndAt: ctx.allDelay.lastEndAt,
                autopilotDelayMinutes: ctx.autopilotDelay.minutes,
                autopilotLastEndAt: ctx.autopilotDelay.lastEndAt,
            });
            for (const [repoId, chainId] of ctx.repoGates) state.restoreRepoGate(repoId, { chainId, implementTaskId: '' });
            const indexOf = load(state, c.queue);
            expect(indexOf(state.pickQueued(c.mode, c.ctx.now)?.key), JSON.stringify(c)).toBe(answer(c.index));
        }
    });

    it('links same-conversation tasks as the TypeScript did', () => {
        expect(decisions.admission.length).toBeGreaterThan(0);
        for (const c of decisions.admission) {
            const state = stateWith();
            const indexOf = load(state, c.queue);
            for (const { predecessorStatus: _status, ...entry } of c.running as Entry[]) state.setRunning(entry, 'running');
            const plan = state.planQueuedAdmission(c.processId, c.hasPredecessorKey, c.beforeQueued, 'new');
            expect({ ...plan, predecessorId: plan.predecessorId ?? undefined, heads: plan.heads.map(indexOf) }, JSON.stringify(c))
                .toEqual({ predecessorId: undefined, ...c.result });
        }
    });

    it('computes cooldown deadlines, gate successors and expiries as the TypeScript did', () => {
        for (const c of decisions.delay) {
            const scope = c.scope as NativeQueueDelayScope;
            const state = stateWith(scope === 'all'
                ? { allDelayMinutes: c.delay.minutes, allLastEndAt: c.delay.lastEndAt }
                : { autopilotDelayMinutes: c.delay.minutes, autopilotLastEndAt: c.delay.lastEndAt });
            load(state, c.queue);
            expect(state.queuedTaskDelayUntil(scope, c.now), JSON.stringify(c)).toBe(answer(c.result));
        }
        for (const c of decisions.gate) {
            const state = stateWith();
            const indexOf = load(state, c.queue);
            expect(indexOf(state.queuedGateSuccessor(c.repoId, c.releasedChain)), JSON.stringify(c)).toBe(answer(c.index));
        }
        for (const c of decisions.sweep) {
            const state = stateWith(c.pauses);
            const indexOf = load(state, c.queue);
            const sweep = state.sweepQueued(c.now);
            expect({ ...sweep, unfreeze: sweep.unfreeze.map(indexOf) }, JSON.stringify(c)).toEqual(c.result);
        }
    });

    it('rejects an unknown mode or scope', () => {
        const state = new NativeTaskQueueState();
        expect(() => state.pickQueued('next' as 'peek', 0)).toThrow(/unknown pick mode 'next'/);
        expect(() => state.queuedTaskDelayUntil('repo' as 'all', 0)).toThrow(/unknown task delay scope 'repo'/);
    });
});
