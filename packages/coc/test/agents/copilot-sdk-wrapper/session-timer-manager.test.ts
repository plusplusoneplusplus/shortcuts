/**
 * Verifies timer start/reset/cleanup and callback firing using fake timers.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { linkAbortSignal, TurnEngine } from '../../../src/agents/turn-engine';

describe('TurnEngine', () => {
    beforeEach(() => { vi.useFakeTimers(); });
    afterEach(() => { vi.useRealTimers(); });

    function makeCallbacks() {
        return {
            onTimeout: vi.fn(),
            onIdleTimeout: vi.fn(),
            onTurnEndGrace: vi.fn(),
        };
    }

    it('records timeout state before invoking each callback', () => {
        let tm: TurnEngine;
        const cb = {
            onTimeout: vi.fn((elapsed: number) => {
                expect(elapsed).toBe(1000);
                expect(tm.wallClockTimedOut).toBe(true);
            }),
            onIdleTimeout: vi.fn((elapsed: number) => {
                expect(elapsed).toBe(500);
                expect(tm.idleTimedOut).toBe(true);
            }),
        };
        tm = new TurnEngine({ timeoutMs: 1000, idleTimeoutMs: 500 }, cb);
        tm.start();
        expect(tm.idleTimedOut).toBe(false);
        expect(tm.wallClockTimedOut).toBe(false);
        vi.advanceTimersByTime(1000);
        expect(cb.onIdleTimeout).toHaveBeenCalledOnce();
        expect(cb.onTimeout).toHaveBeenCalledOnce();
        tm.cleanup();
    });

    describe('linkAbortSignal', () => {
        it('propagates later aborts and removes the listener on cleanup', () => {
            const source = new AbortController();
            const target = new AbortController();
            const cleanup = linkAbortSignal(source.signal, target);

            source.abort();
            expect(target.signal.aborted).toBe(true);

            const nextSource = new AbortController();
            const nextTarget = new AbortController();
            const removeListener = linkAbortSignal(nextSource.signal, nextTarget);
            removeListener();
            nextSource.abort();
            expect(nextTarget.signal.aborted).toBe(false);
            cleanup();
        });

        it('propagates a signal that was already aborted', () => {
            const source = new AbortController();
            source.abort();
            const target = new AbortController();

            linkAbortSignal(source.signal, target);

            expect(target.signal.aborted).toBe(true);
        });
    });

    it('does not record an idle timeout while suppressed', () => {
        let blocked = true;
        const cb = { onIdleTimeout: vi.fn(), isIdleSuppressed: () => blocked };
        const tm = new TurnEngine({ idleTimeoutMs: 500 }, cb);
        tm.start();
        vi.advanceTimersByTime(500);
        expect(tm.idleTimedOut).toBe(false);
        expect(cb.onIdleTimeout).not.toHaveBeenCalled();
        blocked = false;
        vi.advanceTimersByTime(500);
        expect(tm.idleTimedOut).toBe(true);
        expect(cb.onIdleTimeout).toHaveBeenCalledOnce();
        tm.cleanup();
    });

    it('owns usage pollers and stops them at turn cleanup', async () => {
        const cb = vi.fn();
        const read = vi.fn(async () => ({ currentTokens: 42 }));
        const tm = new TurnEngine({ timeoutMs: 60_000 }, { onIdleTimeout: vi.fn() });
        tm.startUsagePolling({ callback: cb, read, intervalMs: 100 });

        await vi.advanceTimersByTimeAsync(100);
        expect(read).toHaveBeenCalledOnce();
        expect(cb).toHaveBeenCalledWith({ currentTokens: 42 });

        tm.cleanup();
        await vi.advanceTimersByTimeAsync(500);
        expect(read).toHaveBeenCalledOnce();
        expect(cb).toHaveBeenCalledOnce();
    });

    it('reports compaction events without letting observer errors fail the turn', () => {
        const event = { id: 'compact-1', phase: 'completed', trigger: 'threshold' } as const;
        const onCompaction = vi.fn(() => { throw new Error('observer failed'); });
        const onCompactionError = vi.fn();
        const tm = new TurnEngine({ timeoutMs: 60_000 }, {
            onIdleTimeout: vi.fn(),
            onCompaction,
            onCompactionError,
        });

        expect(() => tm.reportCompaction(event)).not.toThrow();
        expect(onCompaction).toHaveBeenCalledWith(event);
        expect(onCompactionError).toHaveBeenCalledWith(expect.objectContaining({ message: 'observer failed' }));
        tm.cleanup();
    });

    it('runs registered turn cleanup once and immediately cleans up late registrations', () => {
        const tm = new TurnEngine({ timeoutMs: 60_000 }, { onIdleTimeout: vi.fn() });
        const cleanup = vi.fn();
        tm.registerCleanup(cleanup);
        tm.cleanup();
        tm.cleanup();
        expect(cleanup).toHaveBeenCalledOnce();

        const lateCleanup = vi.fn();
        tm.registerCleanup(lateCleanup);
        expect(lateCleanup).toHaveBeenCalledOnce();
    });

    it('continues cleanup when a registered callback throws', () => {
        const cleanupError = vi.fn();
        const tm = new TurnEngine({ timeoutMs: 60_000 }, {
            onIdleTimeout: vi.fn(),
            onCleanupError: cleanupError,
        });
        const secondCleanup = vi.fn();
        tm.registerCleanup(() => { throw new Error('cleanup failed'); });
        tm.registerCleanup(secondCleanup);

        expect(() => tm.cleanup()).not.toThrow();
        expect(cleanupError).toHaveBeenCalledWith(expect.objectContaining({ message: 'cleanup failed' }));
        expect(secondCleanup).toHaveBeenCalledOnce();
    });

    it('can stop usage polling before the final usage read', async () => {
        const cb = vi.fn();
        const read = vi.fn(async () => ({ currentTokens: 42 }));
        const tm = new TurnEngine({ timeoutMs: 60_000 }, { onIdleTimeout: vi.fn() });
        tm.startUsagePolling({ callback: cb, read, intervalMs: 100 });
        await vi.advanceTimersByTimeAsync(100);
        tm.stopUsagePolling();
        await vi.advanceTimersByTimeAsync(500);
        expect(read).toHaveBeenCalledOnce();
        tm.cleanup();
    });

    // ── Overall timeout ──────────────────────────────────────────────────

    it('fires onTimeout after timeoutMs', () => {
        const cb = makeCallbacks();
        const tm = new TurnEngine({ timeoutMs: 1000 }, cb);
        tm.start();

        vi.advanceTimersByTime(999);
        expect(cb.onTimeout).not.toHaveBeenCalled();

        vi.advanceTimersByTime(2);
        expect(cb.onTimeout).toHaveBeenCalledTimes(1);
    });

    it('cleanup prevents onTimeout from firing', () => {
        const cb = makeCallbacks();
        const tm = new TurnEngine({ timeoutMs: 1000 }, cb);
        tm.start();

        vi.advanceTimersByTime(500);
        tm.cleanup();
        vi.advanceTimersByTime(600);

        expect(cb.onTimeout).not.toHaveBeenCalled();
    });

    // ── Idle timeout ─────────────────────────────────────────────────────

    it('fires onIdleTimeout after idleTimeoutMs with no activity', () => {
        const cb = makeCallbacks();
        const tm = new TurnEngine({ timeoutMs: 60000, idleTimeoutMs: 500 }, cb);
        tm.start();

        vi.advanceTimersByTime(501);
        expect(cb.onIdleTimeout).toHaveBeenCalledTimes(1);
    });

    it('does not fire idle timeout when idleTimeoutMs is 0', () => {
        const cb = makeCallbacks();
        const tm = new TurnEngine({ timeoutMs: 60000, idleTimeoutMs: 0 }, cb);
        tm.start();

        vi.advanceTimersByTime(100000);
        expect(cb.onIdleTimeout).not.toHaveBeenCalled();
    });

    it('does not fire idle timeout when not configured', () => {
        const cb = makeCallbacks();
        const tm = new TurnEngine({ timeoutMs: 60000 }, cb);
        tm.start();

        vi.advanceTimersByTime(100000);
        expect(cb.onIdleTimeout).not.toHaveBeenCalled();
    });

    it('resets idle timer on resetIdleTimer()', () => {
        const cb = makeCallbacks();
        const tm = new TurnEngine({ timeoutMs: 60000, idleTimeoutMs: 500 }, cb);
        tm.start();

        vi.advanceTimersByTime(400);
        tm.resetIdleTimer();
        vi.advanceTimersByTime(400);

        // Should not have fired — reset pushed the deadline forward
        expect(cb.onIdleTimeout).not.toHaveBeenCalled();

        vi.advanceTimersByTime(200);
        expect(cb.onIdleTimeout).toHaveBeenCalledTimes(1);
    });

    // ── Turn-end grace timer ─────────────────────────────────────────────

    it('fires onTurnEndGrace after default 2s', () => {
        const cb = makeCallbacks();
        const tm = new TurnEngine({ timeoutMs: 60000 }, cb);
        tm.start();

        tm.startTurnEndGrace();
        expect(tm.hasTurnEndGraceTimer).toBe(true);

        vi.advanceTimersByTime(2001);
        expect(cb.onTurnEndGrace).toHaveBeenCalledTimes(1);
        expect(tm.hasTurnEndGraceTimer).toBe(false);
    });

    it('fires onTurnEndGrace after custom grace period', () => {
        const cb = makeCallbacks();
        const tm = new TurnEngine({ timeoutMs: 60000, turnEndGraceMs: 500 }, cb);
        tm.start();

        tm.startTurnEndGrace();
        vi.advanceTimersByTime(501);
        expect(cb.onTurnEndGrace).toHaveBeenCalledTimes(1);
    });

    it('cancelTurnEndGrace prevents onTurnEndGrace from firing', () => {
        const cb = makeCallbacks();
        const tm = new TurnEngine({ timeoutMs: 60000 }, cb);
        tm.start();

        tm.startTurnEndGrace();
        expect(tm.hasTurnEndGraceTimer).toBe(true);

        tm.cancelTurnEndGrace();
        expect(tm.hasTurnEndGraceTimer).toBe(false);

        vi.advanceTimersByTime(3000);
        expect(cb.onTurnEndGrace).not.toHaveBeenCalled();
    });

    it('startTurnEndGrace is a no-op if already active', () => {
        const cb = makeCallbacks();
        const tm = new TurnEngine({ timeoutMs: 60000 }, cb);
        tm.start();

        tm.startTurnEndGrace();
        vi.advanceTimersByTime(1000);
        tm.startTurnEndGrace(); // should not reset

        vi.advanceTimersByTime(1001);
        expect(cb.onTurnEndGrace).toHaveBeenCalledTimes(1);
    });

    it('cleanup clears all timers including turn-end grace', () => {
        const cb = makeCallbacks();
        const tm = new TurnEngine({ timeoutMs: 1000, idleTimeoutMs: 500 }, cb);
        tm.start();
        tm.startTurnEndGrace();

        tm.cleanup();

        vi.advanceTimersByTime(10000);
        expect(cb.onTimeout).not.toHaveBeenCalled();
        expect(cb.onIdleTimeout).not.toHaveBeenCalled();
        expect(cb.onTurnEndGrace).not.toHaveBeenCalled();
        expect(tm.hasTurnEndGraceTimer).toBe(false);
    });
});
