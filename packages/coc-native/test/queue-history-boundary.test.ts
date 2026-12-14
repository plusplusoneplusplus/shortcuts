/**
 * N-API boundary tests for the task queue's history and pause reasons.
 *
 * Parity with the TypeScript it replaced is pinned by
 * `rust/core/tests/queue_history.rs` over `golden.json`; forge's
 * `task-queue-history-parity.test.ts` replays the scenarios end to end. Here
 * every recorded history and pause-reason change crosses the wrapper:
 * entries in and out by key, statuses absent when not strings, reasons as
 * fresh copies of the caller's value.
 */

import * as fs from 'fs';
import * as path from 'path';
import { describe, expect, it } from 'vitest';

import { NativeTaskQueueState } from '../src/queue-state';

interface HistoryEntry { id: string; status: string | null }
interface HistoryChange {
    op: 'add' | 'remove' | 'sync' | 'clear';
    before: HistoryEntry[];
    after: HistoryEntry[];
    statuses: { id: string; status: string }[];
    counts: Record<string, number>;
    id?: string;
    status?: string | null;
    keep?: boolean;
    maxSize?: number | null;
}
interface ReasonState { paused: string[]; reasons: [string, string][] }
interface ReasonChange {
    op: 'pauseRepo' | 'resumeRepo' | 'reset';
    before: ReasonState;
    after: ReasonState;
    repoId?: string;
    reason?: string | null;
}

const golden = JSON.parse(fs.readFileSync(
    path.join(__dirname, '..', 'rust', 'core', 'tests', 'fixtures', 'queue_history', 'golden.json'),
    'utf8',
));

const entries = (state: NativeTaskQueueState): HistoryEntry[] =>
    state.historyItems().map(({ id, status }) => ({ id, status: status ?? null }));

const counts = (state: NativeTaskQueueState) => ({
    completed: state.historyCount('completed'),
    failed: state.historyCount('failed'),
    cancelled: state.historyCount('cancelled'),
    total: state.historyCount(),
});

const reasonState = (state: NativeTaskQueueState): ReasonState => ({
    paused: state.pausedRepos(),
    reasons: [...state.pauseReasons()].map(([repo, reason]) => [repo, JSON.stringify(reason)]),
});

describe('task queue history', () => {
    it('makes every recorded history change as the TypeScript did', () => {
        const changes: HistoryChange[] = golden.history;
        expect(new Set(changes.map(c => c.op))).toEqual(new Set(['add', 'remove', 'sync', 'clear']));
        for (const c of changes) {
            const state = new NativeTaskQueueState();
            state.configureHistory(true, Number.NaN);
            for (const e of [...c.before].reverse()) state.addHistory(e.id, e.status ?? undefined);
            expect(entries(state), `before ${JSON.stringify(c)}`).toEqual(c.before);
            const key = c.id === undefined ? undefined : state.findHistory(c.id);
            switch (c.op) {
                case 'add':
                    state.configureHistory(c.keep!, c.maxSize ?? Number.NaN);
                    state.addHistory(c.id!, c.status ?? undefined);
                    break;
                case 'remove':
                    expect(state.removeHistory(key!)).toBe(true);
                    break;
                case 'sync':
                    expect(state.syncHistory(key!, c.id!, c.status ?? undefined)).toBe(true);
                    break;
                case 'clear':
                    state.clearHistory();
                    break;
            }
            expect(entries(state), JSON.stringify(c)).toEqual(c.after);
            expect(state.historyStatuses(), JSON.stringify(c)).toEqual(c.statuses);
            expect(counts(state), JSON.stringify(c)).toEqual(c.counts);
        }
    });

    it('names entries by key, newest first, and reports what a trim dropped', () => {
        const state = new NativeTaskQueueState();
        state.configureHistory(true, 2);
        const a = state.addHistory('a', 'completed')!;
        const b = state.addHistory('a', undefined)!;
        expect(a.trimmed).toEqual([]);
        expect(state.findHistory('a')).toBe(b.key);
        expect(state.historyItems()).toEqual([{ key: b.key, id: 'a' }, { key: a.key, id: 'a', status: 'completed' }]);
        const c = state.addHistory('c', 'failed')!;
        expect(c.trimmed).toEqual([a.key]);
        expect(state.historyKeys()).toEqual([c.key, b.key]);
        expect(state.historyKeys('failed')).toEqual([c.key]);
        expect(state.syncHistory(b.key, 'b', 'running')).toBe(true);
        expect(state.historyStatuses()).toEqual([{ id: 'b', status: 'running' }]);
        expect(state.syncHistory(a.key, 'a', undefined)).toBe(false);
        expect(state.findHistory('a')).toBeUndefined();
        expect(state.removeHistory(b.key)).toBe(true);
        expect(state.removeHistory(b.key)).toBe(false);
        state.configureHistory(true, 0);
        const d = state.addHistory('d', undefined)!;
        expect(d.trimmed).toEqual([d.key, c.key]);
        state.configureHistory(false, 5);
        expect(state.addHistory('e', undefined)).toBeUndefined();
        expect(state.historyCount()).toBe(0);
    });

    it('keeps the cap across reset and empties the history', () => {
        const state = new NativeTaskQueueState();
        state.configureHistory(true, 1);
        state.addHistory('a', 'completed');
        state.reset();
        expect(state.historyItems()).toEqual([]);
        state.addHistory('b', undefined);
        expect(state.addHistory('c', undefined)!.trimmed).toHaveLength(1);
        expect(state.clearHistory()).toHaveLength(1);
    });
});

describe('task queue pause reasons', () => {
    it('makes every recorded pause, resume and reset as the TypeScript did', () => {
        const changes: ReasonChange[] = golden.reasons;
        expect(changes.length).toBeGreaterThan(0);
        for (const c of changes) {
            // Reasons outlive a reset; then the recorded pauses are restored.
            const state = new NativeTaskQueueState();
            for (const [repo, reason] of c.before.reasons) state.pauseRepo(repo, JSON.parse(reason));
            state.reset();
            state.restore({ ...state.snapshot(), pausedRepos: c.before.paused });
            expect(reasonState(state), `before ${JSON.stringify(c)}`).toEqual(c.before);
            if (c.op === 'pauseRepo') state.pauseRepo(c.repoId!, c.reason === null ? undefined : JSON.parse(c.reason!));
            else if (c.op === 'resumeRepo') state.resumeRepo(c.repoId!);
            else state.reset();
            expect(reasonState(state), JSON.stringify(c)).toEqual(c.after);
        }
    });

    it('hands out copies and keeps the first reason of a pause', () => {
        const state = new NativeTaskQueueState();
        const reason = { taskId: 't', displayName: 'x', failedAt: 'now', nested: { list: [1, null] } };
        expect(state.pauseRepo('r1', reason)).toBe(true);
        expect(state.pauseRepo('r1', { other: true })).toBe(false);
        const copy = state.pauseReason<typeof reason>('r1')!;
        expect(copy).toEqual(reason);
        expect(copy).not.toBe(reason);
        copy.displayName = 'changed';
        expect(state.pauseReason<typeof reason>('r1')!.displayName).toBe('x');
        expect(state.pauseReason('r2')).toBeUndefined();
        state.pauseRepo('r2');
        expect([...state.pauseReasons().keys()]).toEqual(['r1']);
        expect(state.resumeRepo('r1')).toBe(true);
        expect(state.pauseReasons().size).toBe(0);
    });
});
