/**
 * N-API boundary tests for the QueueExecutor's slots and cancel marks and
 * the RepoQueueRegistry's keys.
 *
 * Parity with the TypeScript they replaced is pinned by
 * `rust/core/tests/forge_queue_runtime.rs` over `golden.json`; forge's
 * `queue-runtime-parity.test.ts` replays every scenario end to end. Here the
 * recorded executor options and setters cross the wrapper, including
 * options present with `undefined`, and the wrapper's slot tokens, cancel
 * marks, failure rules and registry keys are checked directly.
 */

import * as fs from 'fs';
import * as path from 'path';
import { describe, expect, it } from 'vitest';

import {
    NativeQueueExecutorState,
    NativeRepoQueueKeys,
    forgeQueueFailurePlan,
    forgeQueueMarkerPauseUntil,
    forgeQueueRegistryTotals,
    forgeQueueTaskTimeout,
} from '../src/forge-queue';

const fixtureDir = path.join(__dirname, '..', 'rust', 'core', 'tests', 'fixtures', 'forge_queue_runtime');
const scenarios = JSON.parse(fs.readFileSync(path.join(fixtureDir, 'scenarios.json'), 'utf8'));
const golden = JSON.parse(fs.readFileSync(path.join(fixtureDir, 'golden.json'), 'utf8'));

interface OptionsCase {
    options: Record<string, number>;
    explicitUndefined?: string[];
    setters?: [string, number][];
}

function readout(state: NativeQueueExecutorState) {
    const c = state.counts();
    return {
        max: state.maxConcurrency() ?? null,
        shared: state.sharedConcurrency() ?? null,
        exclusive: state.exclusiveConcurrency() ?? null,
        slots: { shared: [c.sharedLimit, c.sharedRunning], exclusive: [c.exclusiveLimit, c.exclusiveRunning] },
    };
}

describe('NativeQueueExecutorState', () => {
    it('sizes and resizes slots as the pre-port executor did', () => {
        const cases = scenarios.options as OptionsCase[];
        expect(cases).toHaveLength(golden.options.length);
        cases.forEach((testCase, i) => {
            const options: Record<string, number | undefined> = { ...testCase.options };
            for (const key of testCase.explicitUndefined ?? []) options[key] = undefined;
            let state: NativeQueueExecutorState;
            try {
                state = new NativeQueueExecutorState(options);
            } catch (error) {
                expect({ error: (error as Error).message }).toEqual(golden.options[i].created);
                return;
            }
            expect(readout(state)).toEqual(golden.options[i].created);
            (testCase.setters ?? []).forEach(([method, value], j) => {
                let got: unknown;
                try {
                    (state as unknown as Record<string, (n: number) => void>)[method](value);
                    got = readout(state);
                } catch (error) {
                    got = { error: (error as Error).message };
                }
                expect(got).toEqual(golden.options[i].setters[j]);
            });
        });
    });

    it('hands out slot tokens and drops those of a replaced slot', () => {
        const state = new NativeQueueExecutorState({ sharedConcurrency: 2 });
        const a = state.tryAcquire(false);
        const b = state.tryAcquire(false);
        expect(a).toBeTypeOf('number');
        expect(b).toBeTypeOf('number');
        expect(state.tryAcquire(false)).toBeUndefined();
        const x = state.tryAcquire(true) as number;
        expect(state.tryAcquire(true)).toBeUndefined();
        state.setSharedConcurrency(1);
        state.release(a as number);
        expect(state.counts()).toEqual({ sharedLimit: 1, sharedRunning: 0, exclusiveLimit: 1, exclusiveRunning: 1 });
        state.release(x);
        expect(state.counts().exclusiveRunning).toBe(0);
    });

    it('marks only queued tasks and running ones that may be cancelled', () => {
        const state = new NativeQueueExecutorState();
        expect(state.requestCancel('a', undefined, false)).toBe(false);
        expect(state.requestCancel('a', 'completed', false)).toBe(false);
        expect(state.requestCancel('a', 42, false)).toBe(false);
        expect(state.requestCancel('a', 'running', true)).toBe(false);
        expect(state.requestCancel('a', 'running', false)).toBe(true);
        expect(state.requestCancel('b', 'queued', true)).toBe(true);
        expect(state.isCancelled('a')).toBe(true);
        expect(state.forgetCancelled('a')).toBe(true);
        expect(state.forgetCancelled('a')).toBe(false);
        state.clearCancelled();
        expect(state.isCancelled('b')).toBe(false);
    });
});

describe('forge queue executor rules', () => {
    it('plans retries as retryOnFailure, retryCount, retryAttempts and retryDelayMs say', () => {
        const plan = (p: Record<string, unknown>) => forgeQueueFailurePlan({
            retryOnFailure: p.retryOnFailure, retryCount: p.retryCount, retryAttempts: p.retryAttempts, retryDelayMs: p.retryDelayMs,
        });
        expect(plan({})).toEqual({ retry: false });
        expect(plan({ retryOnFailure: true })).toEqual({ retry: true, delayMs: 1000, attempt: 1 });
        expect(plan({ retryOnFailure: 1, retryCount: 2, retryAttempts: 3, retryDelayMs: 0 }))
            .toEqual({ retry: true, delayMs: 0, attempt: 3 });
        expect(plan({ retryOnFailure: true, retryCount: 3 })).toEqual({ retry: false });
        expect(plan({ retryOnFailure: true, retryAttempts: null })).toEqual({ retry: true, delayMs: 1000, attempt: 1 });
    });

    it('reads task timeouts and marker deadlines', () => {
        expect(forgeQueueTaskTimeout(undefined)).toBe(8 * 60 * 60 * 1000);
        expect(forgeQueueTaskTimeout(0)).toBeUndefined();
        expect(forgeQueueTaskTimeout(250)).toBe(250);
        expect(forgeQueueMarkerPauseUntil(undefined, 5)).toBeUndefined();
        expect(forgeQueueMarkerPauseUntil(1.5, 5)).toBe(5 + 1.5 * 60 * 60 * 1000);
        expect(forgeQueueMarkerPauseUntil(null, 5)).toBe(5);
    });
});

describe('NativeRepoQueueKeys', () => {
    it('keys repositories by resolved path in Map order', () => {
        const keys = new NativeRepoQueueKeys();
        const a = keys.getOrInsert('repo-a');
        expect(a).toEqual({ path: path.resolve('repo-a'), slot: a.slot, added: true });
        expect(keys.getOrInsert('./repo-a/')).toEqual({ ...a, added: false });
        const b = keys.getOrInsert(path.resolve('repo-b'));
        expect(keys.find('repo-b')).toEqual({ path: b.path, slot: b.slot });
        expect(keys.find('repo-c')).toBeUndefined();
        expect(keys.relocate('repo-a', 'repo-a')).toBeUndefined();
        expect(keys.relocate('repo-x', 'repo-y')).toBeUndefined();
        expect(() => keys.relocate('repo-a', 'repo-b')).toThrow('Cannot relocate a queue onto another queue');
        expect(keys.relocate('repo-a', 'repo-c')).toEqual({
            slot: a.slot, previous: path.resolve('repo-a'), next: path.resolve('repo-c'),
        });
        expect(keys.entries().map(k => k.path)).toEqual([path.resolve('repo-b'), path.resolve('repo-c')]);
        expect(keys.remove('repo-b')).toEqual({ path: b.path, slot: b.slot });
        expect(keys.remove('repo-b')).toBeUndefined();
        expect(keys.clear()).toEqual([{ path: path.resolve('repo-c'), slot: a.slot }]);
        expect(keys.entries()).toEqual([]);
        expect(keys.getOrInsert('repo-a').slot).not.toBe(a.slot);
    });

    it('sums per-repository counts', () => {
        const row = (n: number) => ({ queued: n, running: n, completed: n, failed: n, cancelled: n, total: 5 * n });
        expect(forgeQueueRegistryTotals([])).toEqual(row(0));
        expect(forgeQueueRegistryTotals([row(1), row(2)])).toEqual(row(3));
    });
});
