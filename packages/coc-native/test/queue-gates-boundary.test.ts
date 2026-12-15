/**
 * N-API boundary tests for the task queue's repository gates.
 *
 * Parity with the TypeScript it replaced is pinned by
 * `rust/core/tests/queue_gates.rs` over `golden.json`; forge's
 * `task-queue-gates-parity.test.ts` replays the scenarios end to end. Here
 * every recorded gate operation crosses the wrapper: gates in and out as
 * plain objects whose own keys keep their order (a key assigned `undefined`
 * included), updates merged like `Object.assign`, `undefined` for no answer.
 */

import * as fs from 'fs';
import * as path from 'path';
import { describe, expect, it } from 'vitest';

import { NativeTaskQueueState, type NativeRepoGate } from '../src/queue-state';

/** A gate as the golden spells it: its defined values plus its keys in order. */
type GateRecord = { keys: string[] } & Record<string, unknown>;

interface Transition {
    op: string;
    args: unknown[];
    before: { repoId: string; gate: GateRecord }[];
    after: { repoId: string; gate: GateRecord }[];
    result: GateRecord | null;
}

const golden = JSON.parse(fs.readFileSync(
    path.join(__dirname, '..', 'rust', 'core', 'tests', 'fixtures', 'queue_gates', 'golden.json'),
    'utf8',
));
const transitions: Transition[] = golden.transitions;

/** The object a golden record stands for. */
function toObject(record: GateRecord): Record<string, unknown> {
    const out: Record<string, unknown> = {};
    for (const key of record.keys) out[key] = record[key];
    return out;
}

function toRecord(gate: object | undefined): GateRecord | null {
    if (!gate) return null;
    const out: GateRecord = { keys: Object.keys(gate) };
    for (const [key, value] of Object.entries(gate)) if (value !== undefined) out[key] = value;
    return out;
}

function gatesOf(state: NativeTaskQueueState) {
    return [...state.repoGates()].map(([repoId, gate]) => ({ repoId, gate: toRecord(gate) }));
}

function apply(state: NativeTaskQueueState, t: Transition): GateRecord | null {
    const [repoId, b, c, d] = t.args as [string, never, never, GateRecord];
    switch (t.op) {
        case 'activate': return toRecord(state.activateRepoGate(repoId, b, c));
        case 'update': return toRecord(state.updateRepoGate(repoId, b, c ?? undefined, toObject(d)));
        case 'release': return toRecord(state.releaseRepoGate(repoId, b ?? undefined));
        case 'restore':
            state.restoreRepoGate(repoId, toObject(b) as unknown as NativeRepoGate);
            return null;
        case 'reset':
            state.reset();
            return null;
        default: throw new Error(`unknown op ${t.op}`);
    }
}

describe('task queue repository gates', () => {
    it('performs every recorded operation as the TypeScript did', () => {
        expect(transitions.length).toBeGreaterThan(0);
        for (const t of transitions) {
            const state = new NativeTaskQueueState();
            for (const { repoId, gate } of t.before) {
                state.restoreRepoGate(repoId, toObject(gate) as unknown as NativeRepoGate);
            }
            expect(gatesOf(state), `before ${JSON.stringify(t)}`).toEqual(t.before);
            expect(apply(state, t), JSON.stringify(t)).toEqual(t.result);
            expect(gatesOf(state), `after ${JSON.stringify(t)}`).toEqual(t.after);
        }
    });

    it('keeps a key assigned undefined, in its place', () => {
        const state = new NativeTaskQueueState();
        state.activateRepoGate('r1', 'c1', 't1');
        state.updateRepoGate('r1', 'c1', 't1', { reason: 'x', endSha: 'e' });
        const gate = state.updateRepoGate('r1', 'c1', undefined, { reason: undefined })!;
        expect(Object.keys(gate)).toEqual(['chainId', 'implementTaskId', 'reason', 'endSha']);
        expect('reason' in gate).toBe(true);
        expect(gate.reason).toBeUndefined();
        expect(JSON.stringify(state.repoGate('r1'))).toBe('{"chainId":"c1","implementTaskId":"t1","endSha":"e"}');
    });

    it('answers absent gates with undefined and holds picks behind a gate', () => {
        const state = new NativeTaskQueueState();
        expect(state.repoGate('r1')).toBeUndefined();
        expect(state.hasRepoGate('r1')).toBe(false);
        expect(state.releaseRepoGate('r1')).toBeUndefined();
        expect(state.updateRepoGate('r1', 'c1', undefined, {})).toBeUndefined();
        expect(state.activateRepoGate('', 'c1', 't1')).toBeUndefined();
        state.pushQueued({ id: 'a', repoId: 'r1', chainId: 'c2', frozen: false, admitted: false, respectBarriers: false }, 'queued');
        state.pushQueued({ id: 'b', repoId: 'r1', chainId: 'c1', frozen: false, admitted: false, respectBarriers: false }, 'queued');
        expect(state.pickQueued('peek', 0)?.index).toBe(0);
        expect(state.activateRepoGate('r1', 'c1', 'b')).toEqual({ chainId: 'c1', implementTaskId: 'b' });
        expect(state.hasRepoGate('r1')).toBe(true);
        expect(state.pickQueued('peek', 0)?.index).toBe(1);
        state.reset();
        expect(state.repoGates().size).toBe(0);
    });

    it('keeps the gates when the scheduling state is restored', () => {
        const state = new NativeTaskQueueState();
        state.activateRepoGate('r1', 'c1', 't1');
        state.restore(new NativeTaskQueueState().snapshot());
        expect(state.repoGate('r1')).toEqual({ chainId: 'c1', implementTaskId: 't1' });
    });
});
