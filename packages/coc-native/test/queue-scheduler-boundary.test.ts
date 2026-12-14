/**
 * N-API boundary tests for the task queue scheduler.
 *
 * Decision parity with the TypeScript it replaced is pinned by
 * `rust/core/tests/queue_scheduler.rs` over `golden.json`; forge's
 * `task-queue-scheduler-parity.test.ts` replays the scenarios end to end.
 * Here every recorded decision crosses the wrapper: camelCase fields, absent
 * optionals, `undefined` for no answer.
 */

import * as fs from 'fs';
import * as path from 'path';
import { describe, expect, it } from 'vitest';

import {
    nativeQueueSchedulerStatus,
    queueGateSuccessor,
    queueInsertIndex,
    queuePickNext,
    queuePlanProcessAdmission,
    queueSweepExpiries,
    queueTaskDelayUntil,
} from '../src/queue-scheduler';

const golden = JSON.parse(fs.readFileSync(
    path.join(__dirname, '..', 'rust', 'core', 'tests', 'fixtures', 'queue_scheduler', 'golden.json'),
    'utf8',
));
const decisions = golden.decisions;
const answer = (index: number | null) => (index === null ? undefined : index);

describe('queue scheduler', () => {
    it('reports the capability as loaded', () => {
        expect(nativeQueueSchedulerStatus().loaded).toBe(true);
    });

    it('places tasks where the TypeScript placed them', () => {
        expect(decisions.insert.length).toBeGreaterThan(0);
        for (const c of decisions.insert) {
            expect(queueInsertIndex(c.queue, c.task, c.route), JSON.stringify(c)).toBe(c.index);
        }
    });

    it('picks the item the TypeScript picked', () => {
        expect(decisions.pick.length).toBeGreaterThan(0);
        for (const c of decisions.pick) {
            const ctx = {
                ...c.ctx,
                repoGates: c.ctx.repoGates.map(([repoId, chainId]: [string, string]) => ({ repoId, chainId })),
            };
            expect(queuePickNext(c.queue, ctx, c.mode), JSON.stringify(c)).toBe(answer(c.index));
        }
    });

    it('links same-conversation tasks as the TypeScript did', () => {
        expect(decisions.admission.length).toBeGreaterThan(0);
        for (const c of decisions.admission) {
            const plan = queuePlanProcessAdmission(c.queue, c.running, c.processId, c.hasPredecessorKey, c.beforeQueued);
            expect({ ...plan, predecessorId: plan.predecessorId ?? undefined }, JSON.stringify(c))
                .toEqual({ predecessorId: undefined, ...c.result });
        }
    });

    it('computes cooldown deadlines, gate successors and expiries as the TypeScript did', () => {
        for (const c of decisions.delay) {
            expect(queueTaskDelayUntil(c.queue, c.scope, c.delay, c.now), JSON.stringify(c)).toBe(answer(c.result));
        }
        for (const c of decisions.gate) {
            expect(queueGateSuccessor(c.queue, c.repoId, c.releasedChain), JSON.stringify(c)).toBe(answer(c.index));
        }
        for (const c of decisions.sweep) {
            expect({ ...queueSweepExpiries(c.queue, c.pauses, c.now) }, JSON.stringify(c)).toEqual(c.result);
        }
    });

    it('rejects an unknown mode or scope', () => {
        const ctx = {
            busyProcessIds: [], pausedRepos: [], repoGates: [], autopilotPaused: false,
            allDelay: {}, autopilotDelay: {}, now: 0,
        };
        expect(() => queuePickNext([], ctx, 'next' as 'peek')).toThrow(/unknown pick mode 'next'/);
        expect(() => queueTaskDelayUntil([], 'repo' as 'all', {}, 0)).toThrow(/unknown task delay scope 'repo'/);
    });
});
