/**
 * Exercises track / untrack / abort / has / count / abortAll in isolation,
 * without any CopilotSDKService dependency.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { SessionManager, IAbortableSession } from '../../../src/agents';
import { setLogger, nullLogger } from '@plusplusoneplusplus/coc-core/logger';

setLogger(nullLogger);

// ── helpers ──────────────────────────────────────────────────────────────────

function makeSession(id: string, disconnectError?: Error): IAbortableSession {
    return {
        sessionId: id,
        disconnect: disconnectError
            ? vi.fn().mockRejectedValue(disconnectError)
            : vi.fn().mockResolvedValue(undefined),
    };
}

// ── tests ─────────────────────────────────────────────────────────────────────

describe('SessionManager', () => {
    let manager: SessionManager;

    beforeEach(() => {
        manager = new SessionManager();
    });

    // ── track / has / count ──────────────────────────────────────────────────

    it('tracks a session', () => {
        const s = makeSession('s1');
        manager.track(s);
        expect(manager.has('s1')).toBe(true);
        expect(manager.count()).toBe(1);
    });

    // ── untrack ───────────────────────────────────────────────────────────────

    it('untracks a session', () => {
        manager.track(makeSession('x'));
        manager.untrack('x');
        expect(manager.has('x')).toBe(false);
        expect(manager.count()).toBe(0);
    });

    // ── abort ─────────────────────────────────────────────────────────────────

    it('abort returns false for unknown session', async () => {
        const result = await manager.abort('ghost');
        expect(result).toBe(false);
    });

    it('abort disconnects the session and untracks it', async () => {
        const s = makeSession('s2');
        manager.track(s);
        const result = await manager.abort('s2');
        expect(result).toBe(true);
        expect(s.disconnect).toHaveBeenCalledOnce();
        expect(manager.has('s2')).toBe(false);
        expect(manager.count()).toBe(0);
    });

    it('abort returns false and untracks when disconnect throws', async () => {
        const s = makeSession('err', new Error('disconnect failed'));
        manager.track(s);
        const result = await manager.abort('err');
        expect(result).toBe(false);
        expect(manager.has('err')).toBe(false);
    });

    it('aborting one session does not affect others', async () => {
        manager.track(makeSession('keep'));
        manager.track(makeSession('remove'));
        await manager.abort('remove');
        expect(manager.has('keep')).toBe(true);
        expect(manager.has('remove')).toBe(false);
    });

    // ── abortAll ──────────────────────────────────────────────────────────────

    it('abortAll disconnects all sessions and clears the map', async () => {
        const sessions = ['a', 'b', 'c'].map(id => makeSession(id));
        sessions.forEach(s => manager.track(s));

        await manager.abortAll();

        for (const s of sessions) {
            expect(s.disconnect).toHaveBeenCalledOnce();
        }
        expect(manager.count()).toBe(0);
    });

    it('abortAll calls disconnect on every session even when one throws', async () => {
        const good = makeSession('good');
        const bad = makeSession('bad', new Error('disconnect failed'));
        manager.track(bad);
        manager.track(good);
        await manager.abortAll();
        expect(good.disconnect).toHaveBeenCalledOnce();
        expect(bad.disconnect).toHaveBeenCalledOnce();
    });

    it('abortAll initiates all disconnects concurrently via allSettled', async () => {
        const order: string[] = [];
        const slow = {
            sessionId: 'slow',
            disconnect: vi.fn(async () => {
                order.push('slow-start');
                await new Promise(r => setTimeout(r, 20));
                order.push('slow-end');
            }),
        };
        const fast = {
            sessionId: 'fast',
            disconnect: vi.fn(async () => {
                order.push('fast-start');
                order.push('fast-end');
            }),
        };
        manager.track(slow);
        manager.track(fast);
        await manager.abortAll();
        // Both should have started before slow finished
        const slowEndIdx = order.indexOf('slow-end');
        const fastStartIdx = order.indexOf('fast-start');
        expect(fastStartIdx).toBeLessThan(slowEndIdx);
    });

    // ── softAbort ─────────────────────────────────────────────────────────────

    it('softAbort returns false for unknown session', async () => {
        const result = await manager.softAbort('ghost');
        expect(result).toBe(false);
    });

    it('softAbort calls session.abort() when available', async () => {
        const abortFn = vi.fn().mockResolvedValue(undefined);
        const s = {
            sessionId: 'soft1',
            disconnect: vi.fn().mockResolvedValue(undefined),
            abort: abortFn,
        };
        manager.track(s);
        const result = await manager.softAbort('soft1');
        expect(result).toBe(true);
        expect(abortFn).toHaveBeenCalledOnce();
        // Does NOT call disconnect — request-runner finally block handles that
        expect(s.disconnect).not.toHaveBeenCalled();
        // Does NOT untrack — request-runner finally block handles that
        expect(manager.has('soft1')).toBe(true);
    });

    it('softAbort falls back to disconnect when abort() is not available', async () => {
        const s = makeSession('no-abort');
        manager.track(s);
        const result = await manager.softAbort('no-abort');
        expect(result).toBe(true);
        expect(s.disconnect).toHaveBeenCalledOnce();
        expect(manager.has('no-abort')).toBe(false);
    });

    it('softAbort falls back to disconnect when abort() throws', async () => {
        const s = {
            sessionId: 'bad-abort',
            disconnect: vi.fn().mockResolvedValue(undefined),
            abort: vi.fn().mockRejectedValue(new Error('abort failed')),
        };
        manager.track(s);
        const result = await manager.softAbort('bad-abort');
        expect(result).toBe(false);
        expect(s.disconnect).toHaveBeenCalledOnce();
        expect(manager.has('bad-abort')).toBe(false);
    });

    it('softAbort handles both abort() and disconnect() failing', async () => {
        const s = {
            sessionId: 'double-fail',
            disconnect: vi.fn().mockRejectedValue(new Error('disconnect failed')),
            abort: vi.fn().mockRejectedValue(new Error('abort failed')),
        };
        manager.track(s);
        const result = await manager.softAbort('double-fail');
        expect(result).toBe(false);
        expect(manager.has('double-fail')).toBe(false);
    });

    // ── steer ──────────────────────────────────────────────────────────────

    it('steer returns false when no turn is attached', async () => {
        expect(await manager.steer('ghost', 'hi')).toBe(false);
    });

    it('steer forwards the prompt to the attached turn', async () => {
        const target = { steer: vi.fn().mockResolvedValue(true) };
        manager.attachSteerTarget('s1', target);
        expect(await manager.steer('s1', 'go left')).toBe(true);
        expect(target.steer).toHaveBeenCalledWith('go left');
    });

    it('steer returns false after the turn detaches', async () => {
        const target = { steer: vi.fn().mockResolvedValue(true) };
        const detach = manager.attachSteerTarget('s1', target);
        detach();
        expect(await manager.steer('s1', 'hi')).toBe(false);
        expect(target.steer).not.toHaveBeenCalled();
    });

    it('a stale detach does not remove a newer turn', async () => {
        const older = { steer: vi.fn().mockResolvedValue(true) };
        const newer = { steer: vi.fn().mockResolvedValue(true) };
        const detachOlder = manager.attachSteerTarget('s1', older);
        manager.attachSteerTarget('s1', newer);
        detachOlder();
        expect(await manager.steer('s1', 'hi')).toBe(true);
        expect(newer.steer).toHaveBeenCalledWith('hi');
        expect(older.steer).not.toHaveBeenCalled();
    });
});
