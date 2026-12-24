/**
 * N-API boundary tests for the task queue's stored order and running set.
 *
 * Parity with the TypeScript it replaced is pinned by
 * `rust/core/tests/queue_order.rs` over `golden.json`; forge's
 * `task-queue-order-parity.test.ts` replays the scenarios end to end. Here
 * every recorded decision crosses the wrapper: the order is loaded item by
 * item, answers come back as keys (mapped to indexes here) and `undefined`
 * stands for no answer.
 */

import * as fs from 'fs';
import * as path from 'path';
import { describe, expect, it } from 'vitest';

import {
    NativeTaskQueueState,
    type NativeQueueDelayScope,
    type NativeQueueSchedulerEntry,
} from '../src/queue-state';

type Entry = NativeQueueSchedulerEntry & { status?: string };
interface Decision {
    order: { queue: Entry[]; running: Entry[]; history: { id: string; status: string }[] };
    state?: Parameters<NativeTaskQueueState['restore']>[0];
    gates?: [string, string, string][];
    [field: string]: unknown;
}

const golden = JSON.parse(fs.readFileSync(
    path.join(__dirname, '..', 'rust', 'core', 'tests', 'fixtures', 'queue_order', 'golden.json'),
    'utf8',
));
const decisions: Record<string, Decision[]> = golden.decisions;

function split({ status, ...entry }: Entry): [NativeQueueSchedulerEntry, string | undefined] {
    return [entry, status];
}

function load(d: Decision): NativeTaskQueueState {
    const state = new NativeTaskQueueState();
    if (d.state) state.restore({ ...state.snapshot(), ...d.state });
    for (const [repoId, chainId, taskId] of d.gates ?? []) state.activateRepoGate(repoId, chainId, taskId);
    for (const item of d.order.queue) state.pushQueued(...split(item));
    for (const item of d.order.running) state.setRunning(...split(item));
    // The reachable history statuses, newest first, as history entries.
    for (const { id, status } of [...d.order.history].reverse()) state.addHistory(id, status);
    return state;
}

/** A key as its index in the queue, `null` for none. */
function indexOf(state: NativeTaskQueueState, key: number | undefined): number | null {
    return key === undefined ? null : state.queuedKeys().indexOf(key);
}

function decide(kind: string, d: Decision): [unknown, unknown] {
    const state = load(d);
    const now = d.now as number;
    const scope = d.scope as NativeQueueDelayScope;
    switch (kind) {
        case 'insert': {
            const [entry, status] = split(d.task as Entry);
            return [indexOf(state, state.insertQueued(entry, status, d.route as boolean)), d.index];
        }
        case 'pick':
            return [indexOf(state, state.pickQueued(d.mode as 'peek' | 'dequeue', now)?.key), d.index];
        case 'admission': {
            const plan = state.planQueuedAdmission(d.processId as string, d.hasPredecessorKey as boolean, d.beforeQueued as boolean, 'new');
            const answer: Record<string, unknown> = {
                setPredecessor: plan.setPredecessor,
                heads: plan.heads.map(key => indexOf(state, key)),
            };
            if (plan.predecessorId !== undefined && plan.predecessorId !== null) answer.predecessorId = plan.predecessorId;
            return [answer, d.result];
        }
        case 'gate':
            return [indexOf(state, state.queuedGateSuccessor(d.repoId as string, d.releasedChain as string)), d.index];
        case 'sweep': {
            const sweep = state.sweepQueued(now);
            return [{ ...sweep, unfreeze: sweep.unfreeze.map(key => indexOf(state, key)) }, d.result];
        }
        case 'delay':
            return [state.queuedTaskDelayUntil(scope, now) ?? null, d.result];
        case 'skip': {
            const skipped = state.skipQueuedTaskDelay(scope, now);
            expect(state.snapshot()).toMatchObject(d.after as object);
            return [skipped, d.result];
        }
        default:
            throw new Error(`unknown decision ${kind}`);
    }
}

const task = (id: string, extra: Partial<NativeQueueSchedulerEntry> = {}): NativeQueueSchedulerEntry => ({
    id, priority: 'normal', frozen: false, admitted: false, respectBarriers: false, ...extra,
});

describe('task queue order', () => {
    it('reaches every recorded decision over the stored order', () => {
        expect(Object.keys(decisions).sort()).toEqual(['admission', 'delay', 'gate', 'insert', 'pick', 'skip', 'sweep']);
        for (const [kind, recorded] of Object.entries(decisions)) {
            expect(recorded.length, kind).toBeGreaterThan(0);
            for (const d of recorded) {
                const [answer, expected] = decide(kind, d);
                expect(answer, `${kind} ${JSON.stringify(d)}`).toEqual(expected);
            }
        }
    });

    it('names items by key, finds the first match by id and moves like a splice', () => {
        const state = new NativeTaskQueueState();
        const marker = state.pushQueued({ marker: true, id: 'x' }, undefined);
        const first = state.pushQueued(task('x'), 'queued');
        const second = state.pushQueued(task('x'), 'queued');
        expect(state.queuedKeys()).toEqual([marker, first, second]);
        expect(state.findQueued('x', 'any')).toEqual({ key: marker, index: 0 });
        expect(state.findQueued('x', 'task')).toEqual({ key: first, index: 1 });
        expect(state.findQueued('y', 'task')).toBeUndefined();
        expect(state.queuedLength()).toBe(3);
        expect(state.queuedTaskCount()).toBe(2);
        expect(state.moveQueued(0, 99)).toBe(true);
        expect(state.queuedKeys()).toEqual([first, second, marker]);
        expect(state.syncQueued(second, task('x', { frozen: true }), 'queued')).toBe(true);
        expect(state.queuedItems()[1]).toMatchObject({ key: second, status: 'queued', entry: { id: 'x', frozen: true } });
        expect(state.removeQueued(first)).toBe(true);
        expect(state.removeQueued(first)).toBe(false);
        expect(state.syncQueued(first, task('x'), undefined)).toBe(false);
        expect(state.clearQueued()).toEqual([second, marker]);
        expect(state.queuedLength()).toBe(0);
        expect(() => state.findQueued('x', 'nope' as never)).toThrow(/unknown queue item kind/);
    });

    it('derives a predecessor status from the queue, running set and history', () => {
        const state = new NativeTaskQueueState();
        const waiter = state.pushQueued(task('w', { processId: 'p', predecessorId: 'a' }), 'queued');
        expect(state.pickQueued('peek', 0)).toEqual({ key: waiter, index: 0 });
        state.addHistory('a', 'running');
        expect(state.historyStatuses()).toEqual([{ id: 'a', status: 'running' }]);
        expect(state.pickQueued('peek', 0)).toBeUndefined();
        state.setRunning(task('a'), 'completed');
        expect(state.pickQueued('peek', 0)?.key).toBe(waiter);
        expect(state.runningItems()).toEqual([expect.objectContaining({ status: 'completed' })]);
        expect(state.deleteRunning('a')).toBe(true);
        expect(state.pickQueued('peek', 0)).toBeUndefined();
        state.reset();
        expect(state.queuedKeys()).toEqual([]);
        expect(state.historyStatuses()).toEqual([]);
    });

    it('clears admissions and plans admission heads as keys', () => {
        const state = new NativeTaskQueueState();
        state.pauseAutopilot();
        const held = state.pushQueued(task('a', { exclusive: true, admitted: true, ownerProcessId: 'p' }), 'queued');
        expect(state.pickQueued('peek', 0)?.key).toBe(held);
        state.clearQueuedAdmissions();
        expect(state.pickQueued('peek', 0)).toBeUndefined();
        expect(state.planQueuedAdmission('p', false, true, 'new')).toMatchObject({ setPredecessor: true, heads: [held] });
    });
});
