/**
 * Covers the durable one-shot lifecycle: arm/fire, terminal marking, failure
 * metadata, startup re-arm (restart recovery), overdue immediate fire, cancel,
 * and the characterization that clearing the timer registry drops the in-memory
 * timer while the durable record survives for re-arming.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { NativeDatabase as Database } from '@plusplusoneplusplus/coc-native';
import { BackgroundScheduler } from '../../../src/server/schedule/background-scheduler';
import { NativeWakeupStore as WakeupStore } from '@plusplusoneplusplus/coc-native';
import { WakeupExecutor, wakeupTimerKey } from '../../../src/server/cron/wakeup-executor';
import type { WakeupExecuteFollowUp } from '../../../src/server/cron/wakeup-executor';
import type { WakeupEntry } from '../../../src/server/cron/wakeup-types';
import { createMockProcessStore, type MockProcessStore } from '../helpers/mock-process-store';

const BASE = Date.UTC(2026, 0, 1, 0, 0, 0); // fixed injected clock

function makeWakeup(overrides: Partial<WakeupEntry> = {}): WakeupEntry {
    return {
        id: overrides.id ?? 'wakeup_1',
        processId: overrides.processId ?? 'proc_1',
        prompt: overrides.prompt ?? 'resume me',
        model: 'model' in overrides ? overrides.model! : null,
        status: overrides.status ?? 'pending',
        createdAt: overrides.createdAt ?? new Date(BASE).toISOString(),
        firesAt: overrides.firesAt ?? new Date(BASE + 60_000).toISOString(),
        firedAt: 'firedAt' in overrides ? overrides.firedAt! : null,
        failureReason: 'failureReason' in overrides ? overrides.failureReason! : null,
        ...('workspaceId' in overrides ? { workspaceId: overrides.workspaceId } : {}),
    };
}

describe('WakeupExecutor', () => {
    let db: Database;
    let store: WakeupStore;
    let processStore: MockProcessStore;
    let jobs: BackgroundScheduler;
    let executeFollowUp: ReturnType<typeof vi.fn>;
    let emit: ReturnType<typeof vi.fn>;

    function makeExecutor(): WakeupExecutor {
        return new WakeupExecutor({
            store,
            processStore,
            scheduler: jobs,
            executeFollowUp: executeFollowUp as unknown as WakeupExecuteFollowUp,
            emit,
            now: () => BASE,
        });
    }

    beforeEach(() => {
        vi.useFakeTimers();
        db = new Database(':memory:');
        store = new WakeupStore(db);
        processStore = createMockProcessStore();
        jobs = new BackgroundScheduler();
        executeFollowUp = vi.fn().mockResolvedValue(undefined);
        emit = vi.fn();
    });

    afterEach(() => {
        jobs.cancelPrefix('');
        try { db.close(); } catch { /* ok */ }
        vi.useRealTimers();
    });

    describe('arm & fire', () => {
        it.each(['completed', 'cancelled', 'running', 'queued'])('does not replay an overdue restart resume for a %s chat', async status => {
            const w = makeWakeup({ id: 'restart-resume_old', firesAt: new Date(BASE - 1).toISOString() });
            store.insert(w);
            processStore.processes.set('proc_1', {
                id: 'proc_1', status, metadata: { type: 'chat', restartResume: {
                    interruptedAt: new Date(BASE - 100).toISOString(), firesAt: w.firesAt, attempt: 1, wakeupId: w.id,
                } },
            } as never);
            makeExecutor().armAll();
            await vi.advanceTimersByTimeAsync(1);
            expect(executeFollowUp).not.toHaveBeenCalled();
            expect(store.getById(w.id)?.status).toBe('cancelled');
        });

        it.each([false, true])('only replays the matching unfinished restart recovery (superseded: %s)', async superseded => {
            const w = makeWakeup({ id: 'restart-resume_pending', firesAt: new Date(BASE - 1).toISOString() });
            store.insert(w);
            processStore.processes.set('proc_1', {
                id: 'proc_1', status: 'failed', metadata: { type: 'chat', mode: 'ask', restartResume: {
                    interruptedAt: new Date(BASE - 100).toISOString(), firesAt: w.firesAt, attempt: 1, wakeupId: superseded ? 'restart-resume_new' : w.id,
                } },
            } as never);
            makeExecutor().armAll();
            await vi.advanceTimersByTimeAsync(1);
            expect(executeFollowUp).toHaveBeenCalledTimes(superseded ? 0 : 1);
        });
        it('fires the follow-up after the delay and marks the wakeup fired', async () => {
            const w = makeWakeup({ id: 'w1', model: 'claude-opus-4-8' });
            store.insert(w);
            makeExecutor().arm(w);

            expect(jobs.has(wakeupTimerKey('w1'))).toBe(true);
            await vi.advanceTimersByTimeAsync(60_000);

            expect(executeFollowUp).toHaveBeenCalledTimes(1);
            const args = executeFollowUp.mock.calls[0];
            expect(args[0]).toBe('proc_1');
            expect(args[1]).toBe('resume me');
            expect(args[7]).toBe('claude-opus-4-8'); // model
            expect(args[8]).toEqual({ source: 'wakeup', wakeupId: 'w1' }); // turnSource

            const got = store.getById('w1')!;
            expect(got.status).toBe('fired');
            expect(got.firedAt).toBe(new Date(BASE).toISOString());
            expect(emit).toHaveBeenCalledWith(expect.objectContaining({ type: 'wakeup-fired' }));
            // One-shot: the timer is dropped after firing.
            expect(jobs.has(wakeupTimerKey('w1'))).toBe(false);
        });

        it('does not arm a terminal wakeup', () => {
            const w = makeWakeup({ id: 'w1', status: 'fired', firedAt: 'x' });
            store.insert(w);
            makeExecutor().arm(w);
            expect(jobs.has(wakeupTimerKey('w1'))).toBe(false);
        });

        it('does not re-fire a wakeup that became terminal after arming', async () => {
            const w = makeWakeup({ id: 'w1' });
            store.insert(w);
            const exec = makeExecutor();
            exec.arm(w);
            // Simulate the record going terminal out-of-band before the timer fires.
            store.markFired('w1', 'x');

            await vi.advanceTimersByTimeAsync(60_000);
            expect(executeFollowUp).not.toHaveBeenCalled();
        });
    });

    describe('failure metadata', () => {
        it('marks the wakeup failed and persists the failure reason', async () => {
            executeFollowUp.mockRejectedValueOnce(new Error('provider disabled'));
            const w = makeWakeup({ id: 'w1' });
            store.insert(w);
            makeExecutor().arm(w);

            await vi.advanceTimersByTimeAsync(60_000);

            const got = store.getById('w1')!;
            expect(got.status).toBe('failed');
            expect(got.failureReason).toBe('provider disabled');
            expect(got.firedAt).toBe(new Date(BASE).toISOString());
            expect(emit).toHaveBeenCalledWith(expect.objectContaining({ type: 'wakeup-failed' }));
        });
    });

    describe('startup re-arm (restart recovery)', () => {
        it('armAll re-arms pending wakeups persisted before restart', async () => {
            // Simulate a wakeup persisted by a previous process, no live timer.
            store.insert(makeWakeup({ id: 'w1', firesAt: new Date(BASE + 30_000).toISOString() }));

            // Fresh executor (as on restart) arms from the store.
            makeExecutor().armAll();
            expect(jobs.has(wakeupTimerKey('w1'))).toBe(true);

            await vi.advanceTimersByTimeAsync(30_000);
            expect(executeFollowUp).toHaveBeenCalledTimes(1);
            expect(store.getById('w1')!.status).toBe('fired');
        });

        it('fires overdue wakeups immediately on re-arm', async () => {
            // firesAt is in the past relative to the injected clock.
            store.insert(makeWakeup({ id: 'w1', firesAt: new Date(BASE - 5_000).toISOString() }));

            makeExecutor().armAll();
            await vi.advanceTimersByTimeAsync(0);

            expect(executeFollowUp).toHaveBeenCalledTimes(1);
            expect(store.getById('w1')!.status).toBe('fired');
        });

        it('does not arm non-pending wakeups on startup', () => {
            store.insert(makeWakeup({ id: 'fired', status: 'fired', firedAt: 'x' }));
            store.insert(makeWakeup({ id: 'cancelled', status: 'cancelled' }));
            makeExecutor().armAll();
            expect(jobs.has(wakeupTimerKey('fired'))).toBe(false);
            expect(jobs.has(wakeupTimerKey('cancelled'))).toBe(false);
        });
    });

    describe('fireNow', () => {
        it('runs a pending wakeup early with the note before its prompt, once, and drops its timer', async () => {
            const w = makeWakeup({ id: 'w1' });
            store.insert(w);
            const executor = makeExecutor();
            executor.arm(w);

            expect(executor.fireNow('w1', 'PR #7 was merged.')).toBe(true);
            // A second early fire while the first is handed off is refused.
            expect(executor.fireNow('w1', 'again')).toBe(false);
            await vi.advanceTimersByTimeAsync(0);

            expect(executeFollowUp).toHaveBeenCalledTimes(1);
            expect(executeFollowUp.mock.calls[0][1]).toBe('PR #7 was merged.\n\nresume me');
            expect(executeFollowUp.mock.calls[0][8]).toEqual({ source: 'wakeup', wakeupId: 'w1' });
            expect(store.getById('w1')!.status).toBe('fired');
            expect(jobs.has(wakeupTimerKey('w1'))).toBe(false);
            await vi.advanceTimersByTimeAsync(60_000);
            expect(executeFollowUp).toHaveBeenCalledTimes(1);
            expect(executor.fireNow('w1')).toBe(false);
        });

        it('refuses missing and terminal wakeups', () => {
            store.insert(makeWakeup({ id: 'done', status: 'fired' }));
            const executor = makeExecutor();
            expect(executor.fireNow('missing')).toBe(false);
            expect(executor.fireNow('done')).toBe(false);
            expect(executeFollowUp).not.toHaveBeenCalled();
        });
    });

    describe('cancel', () => {
        it('disarms the timer and marks the wakeup cancelled', async () => {
            const w = makeWakeup({ id: 'w1' });
            store.insert(w);
            const exec = makeExecutor();
            exec.arm(w);

            expect(exec.cancel('w1')).toBe(true);
            expect(jobs.has(wakeupTimerKey('w1'))).toBe(false);
            expect(store.getById('w1')!.status).toBe('cancelled');
            expect(emit).toHaveBeenCalledWith(expect.objectContaining({ type: 'wakeup-cancelled' }));

            await vi.advanceTimersByTimeAsync(60_000);
            expect(executeFollowUp).not.toHaveBeenCalled();
        });
    });

    describe('characterization: durability vs in-memory timers', () => {
        it('clearing the timer registry drops the timer but keeps the durable record', async () => {
            const w = makeWakeup({ id: 'w1' });
            store.insert(w);
            makeExecutor().arm(w);
            expect(jobs.has(wakeupTimerKey('w1'))).toBe(true);

            // Simulate a server restart / shutdown clearing every timer.
            jobs.cancelPrefix('');
            await vi.advanceTimersByTimeAsync(60_000);

            // The in-memory timer is gone — the follow-up did not run...
            expect(executeFollowUp).not.toHaveBeenCalled();
            // ...but the durable record survives and is still recoverable.
            expect(store.getById('w1')!.status).toBe('pending');
            expect(store.getPending().map(x => x.id)).toContain('w1');

            // A fresh executor re-arms it from the store and it fires.
            makeExecutor().armAll();
            await vi.advanceTimersByTimeAsync(60_000);
            expect(executeFollowUp).toHaveBeenCalledTimes(1);
            expect(store.getById('w1')!.status).toBe('fired');
        });

        it('shutdownAll disarms pending timers without mutating persisted state', () => {
            const w = makeWakeup({ id: 'w1' });
            store.insert(w);
            const exec = makeExecutor();
            exec.arm(w);
            expect(jobs.has(wakeupTimerKey('w1'))).toBe(true);

            exec.shutdownAll();
            expect(jobs.has(wakeupTimerKey('w1'))).toBe(false);
            expect(store.getById('w1')!.status).toBe('pending');
        });
    });
});
