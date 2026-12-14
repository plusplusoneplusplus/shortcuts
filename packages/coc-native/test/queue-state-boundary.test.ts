/**
 * N-API boundary tests for the task queue state.
 *
 * Parity with the TypeScript it replaced is pinned by
 * `rust/core/tests/queue_state.rs` over `golden.json`; forge's
 * `task-queue-state-parity.test.ts` replays the scenarios end to end. Here
 * every recorded state operation crosses the wrapper: snapshots in and out,
 * camelCase fields, absent optionals, `undefined` for no answer. Decisions
 * the old manager made over a queue run over that queue loaded into the
 * stored order.
 */

import * as fs from 'fs';
import * as path from 'path';
import { describe, expect, it } from 'vitest';

import {
    NativeTaskQueueState,
    nativeQueueStateStatus,
    type NativeQueueSchedulerEntry,
    type NativeQueueStateSnapshot,
} from '../src/queue-state';

interface Transition {
    op: string;
    args: unknown[];
    before: NativeQueueStateSnapshot;
    after: NativeQueueStateSnapshot;
    result: unknown;
    queue?: NativeQueueSchedulerEntry[];
    gates?: { repoId: string; chainId: string }[];
    now?: number;
}

const golden = JSON.parse(fs.readFileSync(
    path.join(__dirname, '..', 'rust', 'core', 'tests', 'fixtures', 'queue_state', 'golden.json'),
    'utf8',
));
const transitions: Transition[] = golden.transitions;

/** Drop `undefined` members, as the golden's JSON does. */
const plain = (value: unknown) => JSON.parse(JSON.stringify(value ?? null));

/** The recorded queue, loaded into the state's stored order; keys map back to indexes. */
function loadQueue(state: NativeTaskQueueState, t: Transition): (key: number) => number {
    state.clearQueued();
    for (const entry of t.queue!) state.pushQueued(entry, undefined);
    const keys = state.queuedKeys();
    return key => keys.indexOf(key);
}

function apply(state: NativeTaskQueueState, t: Transition): unknown {
    const [a, b] = t.args as [never, never];
    const indexOf = t.queue ? loadQueue(state, t) : undefined;
    switch (t.op) {
        case 'pause': return state.pause(a ?? undefined);
        case 'resume': return state.resume();
        case 'pauseAutopilot': return state.pauseAutopilot(a ?? undefined);
        case 'resumeAutopilot': return state.resumeAutopilot();
        case 'enterDrainMode': return state.enterDrainMode();
        case 'exitDrainMode': return state.exitDrainMode();
        case 'pauseRepo': return state.pauseRepo(a);
        case 'resumeRepo': return state.resumeRepo(a);
        case 'setTaskDelayMinutes': return state.setTaskDelayMinutes(a, b);
        case 'skipTaskDelay': return state.skipQueuedTaskDelay(a, t.now!);
        case 'taskDelayUntil': return state.queuedTaskDelayUntil(a, t.now!);
        case 'recordTaskEnd': return state.recordTaskEnd(a, b);
        case 'reset': return state.reset();
        case 'taskStarted': return state.taskStarted(a);
        case 'taskEnded': return state.taskEnded(a);
        case 'beginExecution': return state.beginExecution(a, b);
        case 'endExecution': return state.endExecution(a);
        case 'pickNext': {
            // The gates the pick read, restored into the state that holds them.
            for (const { repoId, chainId } of t.gates!) state.restoreRepoGate(repoId, { chainId, implementTaskId: '' });
            const index = state.pickQueued(a, t.now!)?.index;
            for (const { repoId } of t.gates!) state.releaseRepoGate(repoId);
            return index;
        }
        case 'sweep': {
            const sweep = state.sweepQueued(t.now!);
            return { ...sweep, unfreeze: sweep.unfreeze.map(indexOf!) };
        }
        default: throw new Error(`unknown op ${t.op}`);
    }
}

describe('task queue state', () => {
    it('reports the capability as loaded', () => {
        expect(nativeQueueStateStatus().loaded).toBe(true);
    });

    it('performs every recorded operation as the TypeScript did', () => {
        expect(transitions.length).toBeGreaterThan(0);
        const state = new NativeTaskQueueState();
        for (const t of transitions) {
            state.restore(t.before);
            expect(plain(state.snapshot()), `before ${JSON.stringify(t)}`).toEqual(t.before);
            expect(plain(apply(state, t)), JSON.stringify(t)).toEqual(t.result);
            expect(plain(state.snapshot()), `after ${JSON.stringify(t)}`).toEqual(t.after);
        }
    });

    it('answers absent values with undefined', () => {
        const state = new NativeTaskQueueState();
        expect(state.pausedUntil()).toBeUndefined();
        expect(state.autopilotPausedUntil()).toBeUndefined();
        expect(state.taskDelayMinutes('all')).toBeUndefined();
        expect(state.queuedTaskDelayUntil('all', 0)).toBeUndefined();
        expect(state.pickQueued('peek', 0)).toBeUndefined();
        expect(state.pause(Number.POSITIVE_INFINITY)).toBe(true);
        expect(state.pausedUntil()).toBeUndefined();
        expect(state.hasTimedPause()).toBe(false);
    });

    it('keeps one state per handle', () => {
        const a = new NativeTaskQueueState();
        const b = new NativeTaskQueueState();
        a.pauseRepo('r1');
        a.taskStarted('p1');
        expect(b.pausedRepos()).toEqual([]);
        expect(b.snapshot().runningProcessIds).toEqual([]);
        expect(a.isRepoPaused('r1')).toBe(true);
    });

    it('rejects an unknown mode or scope', () => {
        const state = new NativeTaskQueueState();
        expect(() => state.pickQueued('next' as 'peek', 0)).toThrow(/unknown pick mode 'next'/);
        expect(() => state.setTaskDelayMinutes('repo' as 'all', 1)).toThrow(/unknown task delay scope 'repo'/);
    });
});
