/**
 * N-API boundary tests for a task's moves between the queue, the running set
 * and the history, cancel relinking, admission rollback and the stats.
 *
 * Parity with the TypeScript it replaced is pinned by
 * `rust/core/tests/queue_taskstore.rs` over `golden.json`; forge's
 * `task-queue-taskstore-parity.test.ts` replays the scenarios end to end.
 * Here every recorded move, relink, stats answer and rollback crosses the
 * wrapper: entries in, history entries and keys out, stats keyed as forge's
 * `QueueStats` with the pause reason as a fresh copy.
 */

import * as fs from 'fs';
import * as path from 'path';
import { describe, expect, it } from 'vitest';

import { NativeTaskQueueState, type NativeQueueSchedulerEntry, type NativeQueueStateSnapshot } from '../src/queue-state';

type Item = NativeQueueSchedulerEntry & { status: string | null };
interface Dump {
    state: NativeQueueStateSnapshot;
    queue: Item[];
    running: Item[];
    history: { id: string; status: string | null }[];
    gates: [string, string, string][];
    reasons: [string, string][];
    limits: { keep: boolean; maxSize: number | null };
}
interface Fact { id: string; processId: string | null; exclusive: boolean }
interface Transition {
    op: string;
    args: unknown[];
    where: string;
    now: number;
    tasks: Fact[];
    result: unknown;
    before: Dump;
    after: Dump;
}

const golden = JSON.parse(fs.readFileSync(
    path.join(__dirname, '..', 'rust', 'core', 'tests', 'fixtures', 'queue_taskstore', 'golden.json'),
    'utf8',
));

const fields = ({ status: _status, ...entry }: Item): NativeQueueSchedulerEntry => entry;

function load(d: Dump): NativeTaskQueueState {
    const state = new NativeTaskQueueState();
    for (const [repo, reason] of d.reasons) state.pauseRepo(repo, JSON.parse(reason));
    state.restore(d.state);
    for (const [repo, chain, task] of d.gates) state.activateRepoGate(repo, chain, task);
    for (const item of d.queue) state.pushQueued(fields(item), item.status ?? undefined);
    for (const item of d.running) state.setRunning(fields(item), item.status ?? undefined);
    state.configureHistory(true, NaN);
    for (const e of [...d.history].reverse()) state.addHistory(e.id, e.status ?? undefined);
    state.configureHistory(d.limits.keep, d.limits.maxSize ?? NaN);
    return state;
}

/** Defined values only, as the golden keeps them. */
const plain = <T>(value: T): T => JSON.parse(JSON.stringify(value, (_k, v) => (v === null ? undefined : v)));

function item({ status, entry }: { status?: string | null; entry: NativeQueueSchedulerEntry }): Item {
    return { ...plain(entry), status: status ?? null };
}

function dump(state: NativeTaskQueueState): Omit<Dump, 'limits'> {
    return {
        state: plain(state.snapshot()),
        queue: state.queuedItems().map(item),
        running: state.runningItems().map(item),
        history: state.historyItems().map(({ id, status }) => ({ id, status: status ?? null })),
        gates: [...state.repoGates()].map(([repo, gate]) => [repo, gate.chainId, gate.implementTaskId]),
        reasons: [...state.pauseReasons()].map(([repo, reason]) => [repo, JSON.stringify(reason)]),
    };
}

const withoutLimits = ({ limits: _limits, ...rest }: Dump) => rest;
const find = (list: Item[], id: string) => fields(list.find(e => !e.marker && e.id === id)!);
const queuedKey = (state: NativeTaskQueueState, id: string) => state.findQueued(id, 'task')?.key;
const running = (state: NativeTaskQueueState, id: string) => state.runningItems().some(r => r.entry.id === id);

function replay(state: NativeTaskQueueState, t: Transition): void {
    const id = t.args[0] as string;
    const finish = (f: Fact, status: string) =>
        state.finishRunning(f.id, f.processId ?? undefined, status, t.now, f.exclusive);
    switch (t.op) {
        case 'markStarted': {
            const key = queuedKey(state, id);
            if (key !== undefined) expect(state.startQueued(key, find(t.after.running, id))).toBe(true);
            return;
        }
        case 'markCompleted':
        case 'markFailed':
        case 'forceFailTask':
            if (running(state, id)) finish(t.tasks[0], t.op === 'markCompleted' ? 'completed' : 'failed');
            return;
        case 'cancelTask':
            if (running(state, id) && t.result === true) finish(t.tasks[0], 'cancelled');
            return;
        case 'forceFailRunning':
            for (const f of t.tasks) finish(f, 'failed');
            return;
        case 'markRetry':
            if (running(state, id) && t.args[1] !== false) {
                state.requeueRunning(id, t.tasks[0].processId ?? undefined, find(t.after.queue, id));
            }
            return;
        case 'requeueFromHistory': {
            const key = state.findHistory(id);
            if (key !== undefined) expect(state.requeueFromHistory(key, find(t.after.queue, id))).toBeTypeOf('number');
            return;
        }
        case 'returnToHistory': {
            const key = queuedKey(state, id);
            if (key !== undefined) state.finishQueued(key, id, 'completed');
            return;
        }
        case 'reActivate': {
            const historyKey = state.findHistory(id);
            const key = queuedKey(state, id);
            if (historyKey !== undefined) expect(state.startFromHistory(historyKey, find(t.after.running, id))).toBe(true);
            else if (key !== undefined) expect(state.startQueued(key, find(t.after.running, id))).toBe(true);
            return;
        }
    }
}

describe('task queue task bookkeeping', () => {
    it('makes every recorded move as the TypeScript did', () => {
        const transitions: Transition[] = golden.transitions;
        expect(transitions.length).toBeGreaterThan(100);
        for (const t of transitions) {
            if (t.op === 'cancelTask' && t.where === 'queue') continue;
            const state = load(t.before);
            replay(state, t);
            expect(dump(state), JSON.stringify({ op: t.op, args: t.args })).toEqual(withoutLimits(t.after));
            expect(state.isIdle()).toBe(t.after.queue.every(e => e.marker) && t.after.running.length === 0);
        }
    });

    it('finds the successors each cancellation relinked', () => {
        for (const r of golden.relinks as { queue: Item[]; id: string; relinked: string[] }[]) {
            const state = new NativeTaskQueueState();
            for (const e of r.queue) state.pushQueued(fields(e), e.status ?? undefined);
            state.removeQueued(queuedKey(state, r.id)!);
            const ids = new Map(state.queuedItems().map(i => [i.key, i.entry.id]));
            expect(state.queuedSuccessors(r.id).map(key => ids.get(key))).toEqual(r.relinked);
        }
    });

    it('answers every recorded getStats()', () => {
        for (const s of golden.stats as { now: number; state: Dump; stats: Record<string, unknown> }[]) {
            expect(plain(load(s.state).stats(s.now))).toEqual(s.stats);
        }
    });

    it('rolls back every recorded failed admission', () => {
        let released = 0;
        for (const r of golden.rollbacks as { before: Dump; entry: Item; after: Dump }[]) {
            const state = load(r.before);
            const entry = fields(r.entry);
            const repo = entry.repoId ?? undefined;
            const hadGate = repo !== undefined && state.hasRepoGate(repo);
            const key = state.insertQueued(entry, 'queued', true);
            if (repo !== undefined && entry.chainId) state.activateRepoGate(repo, entry.chainId, entry.id);
            if (state.rollbackAdmission(key, repo, entry.id, hadGate)) released++;
            const after = dump(state);
            expect({ queue: after.queue, gates: after.gates }).toEqual({ queue: r.after.queue, gates: r.after.gates });
        }
        expect(released).toBeGreaterThan(0);
        // A task a listener already removed leaves nothing to dequeue; the gate decision stands.
        const state = new NativeTaskQueueState();
        state.activateRepoGate('r', 'c', 't');
        expect(state.rollbackAdmission(undefined, 'r', 't', false)).toBe(true);
        expect(state.hasRepoGate('r')).toBe(false);
    });
});
