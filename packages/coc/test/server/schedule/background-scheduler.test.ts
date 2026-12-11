/**
 * Tests for the shared BackgroundScheduler: one-shot and recurring jobs,
 * replace/cancel/reconcile, overlap, enabled gating, failure backoff,
 * long-delay stepping, runNow and shutdown. Uses a manual clock, no real timers.
 */

import { describe, it, expect } from 'vitest';
import { BackgroundScheduler, type Clock } from '../../../src/server/schedule/background-scheduler';

function manualClock(start = 1_000_000) {
    let t = start;
    let seq = 0;
    const timers = new Map<number, { at: number; cb: () => void }>();
    const clock: Clock = {
        now: () => t,
        setTimeout: (cb, ms) => { const id = ++seq; timers.set(id, { at: t + ms, cb }); return id; },
        clearTimeout: id => { timers.delete(id as number); },
    };
    /** Advance time, firing due timers in order (including ones armed while advancing). */
    const advance = async (ms: number) => {
        const end = t + ms;
        for (;;) {
            const due = [...timers.entries()].filter(([, v]) => v.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
            if (!due) break;
            timers.delete(due[0]);
            t = Math.max(t, due[1].at);
            due[1].cb();
            await flush();
        }
        t = end;
    };
    return { clock, advance, pending: () => timers.size, delays: () => [...timers.values()].map(v => v.at - t) };
}

const flush = async () => { for (let i = 0; i < 5; i++) await Promise.resolve(); };

describe('BackgroundScheduler', () => {
    it('runs a one-shot job once after its delay, then forgets it', async () => {
        const c = manualClock();
        const s = new BackgroundScheduler({ clock: c.clock });
        let runs = 0;
        s.register({ id: 'a', when: { after: 500 }, run: () => { runs++; } });
        expect(s.nextRunAt('a')).toBe(c.clock.now() + 500);
        await c.advance(499);
        expect(runs).toBe(0);
        await c.advance(1);
        expect(runs).toBe(1);
        expect(s.has('a')).toBe(false);
    });

    it('runs an absolute-time job immediately when the time has passed', async () => {
        const c = manualClock();
        const s = new BackgroundScheduler({ clock: c.clock });
        let runs = 0;
        s.register({ id: 'past', when: { at: new Date(c.clock.now() - 10_000) }, run: () => { runs++; } });
        await c.advance(0);
        expect(runs).toBe(1);
    });

    it('re-arms a recurring job after each run settles', async () => {
        const c = manualClock();
        const s = new BackgroundScheduler({ clock: c.clock });
        let runs = 0;
        s.register({ id: 'r', when: { every: 100 }, run: () => { runs++; } });
        await c.advance(350);
        expect(runs).toBe(3);
        expect(s.has('r')).toBe(true);
    });

    it('replacing a job cancels its pending timer', async () => {
        const c = manualClock();
        const s = new BackgroundScheduler({ clock: c.clock });
        const runs: string[] = [];
        s.register({ id: 'x', when: { after: 100 }, run: () => { runs.push('old'); } });
        s.register({ id: 'x', when: { after: 300 }, run: () => { runs.push('new'); } });
        expect(c.pending()).toBe(1);
        await c.advance(300);
        expect(runs).toEqual(['new']);
    });

    it('cancel, cancelPrefix and reconcile manage job families', () => {
        const c = manualClock();
        const s = new BackgroundScheduler({ clock: c.clock });
        const noop = () => {};
        for (const id of ['cron:1', 'cron:2', 'trigger:1']) s.register({ id, when: { after: 10 }, run: noop });
        s.cancel('cron:1');
        expect(s.ids('cron:')).toEqual(['cron:2']);
        s.reconcile('trigger:', [{ id: 'trigger:2', when: { after: 10 }, run: noop }]);
        expect(s.ids('trigger:')).toEqual(['trigger:2']);
        s.cancelPrefix('cron:');
        expect(s.ids()).toEqual(['trigger:2']);
        expect(c.pending()).toBe(1);
    });

    it('skips an overlapping firing by default and allows it when asked', async () => {
        for (const overlap of ['skip', 'allow'] as const) {
            const c = manualClock();
            const s = new BackgroundScheduler({ clock: c.clock });
            let started = 0;
            let release!: () => void;
            const gate = new Promise<void>(resolve => { release = resolve; });
            s.register({ id: 'slow', when: { every: 10 }, overlap, run: async () => { started++; await gate; } });
            await c.advance(10);
            expect(started).toBe(1);
            // A recurring job re-arms only after the run settles, so force a second firing.
            void s.runNow('slow');
            await flush();
            expect(started).toBe(overlap === 'skip' ? 1 : 2);
            release();
            await flush();
        }
    });

    it('skips disabled firings but keeps a recurring job armed', async () => {
        const c = manualClock();
        const s = new BackgroundScheduler({ clock: c.clock });
        let enabled = false;
        let runs = 0;
        s.register({ id: 'g', when: { every: 50 }, enabled: () => enabled, run: () => { runs++; } });
        await c.advance(100);
        expect(runs).toBe(0);
        enabled = true;
        await c.advance(50);
        expect(runs).toBe(1);
    });

    it('treats an enabled check that throws as disabled and keeps the job armed', async () => {
        const c = manualClock();
        const s = new BackgroundScheduler({ clock: c.clock });
        let broken = true;
        let runs = 0;
        s.register({ id: 't', when: { every: 50 }, enabled: () => { if (broken) throw new Error('database connection is closed'); return true; }, run: () => { runs++; } });
        await c.advance(100);
        expect(runs).toBe(0);
        expect(s.nextRunAt('t')).toBeDefined();
        broken = false;
        await c.advance(50);
        expect(runs).toBe(1);
    });

    it('backs off exponentially after failures and resets after a success', async () => {
        const c = manualClock();
        const s = new BackgroundScheduler({ clock: c.clock });
        let fail = true;
        s.register({
            id: 'b', when: { every: 100 }, backoff: { baseMs: 1_000, maxMs: 3_000 },
            run: () => { if (fail) throw new Error('boom'); },
        });
        const t0 = c.clock.now();
        await c.advance(100);
        expect(s.nextRunAt('b')! - c.clock.now()).toBe(1_000);
        await c.advance(1_000);
        expect(s.nextRunAt('b')! - c.clock.now()).toBe(2_000);
        await c.advance(2_000);
        expect(s.nextRunAt('b')! - c.clock.now()).toBe(3_000);
        fail = false;
        await c.advance(3_000);
        expect(s.nextRunAt('b')! - c.clock.now()).toBe(100);
        expect(c.clock.now() - t0).toBe(6_100);
    });

    it('arms delays past the 32-bit timer limit in steps', async () => {
        const c = manualClock();
        const s = new BackgroundScheduler({ clock: c.clock });
        const thirtyDays = 30 * 24 * 60 * 60 * 1000;
        let runs = 0;
        s.register({ id: 'far', when: { after: thirtyDays }, run: () => { runs++; } });
        expect(Math.max(...c.delays())).toBeLessThanOrEqual(2_147_483_647);
        await c.advance(thirtyDays - 1);
        expect(runs).toBe(0);
        await c.advance(1);
        expect(runs).toBe(1);
    });

    it('runNow fires immediately and a recurring job keeps its schedule', async () => {
        const c = manualClock();
        const s = new BackgroundScheduler({ clock: c.clock });
        let runs = 0;
        s.register({ id: 'n', when: { every: 1_000 }, run: () => { runs++; } });
        await s.runNow('n');
        expect(runs).toBe(1);
        expect(s.nextRunAt('n')).toBe(c.clock.now() + 1_000);
    });

    it('shutdown clears timers, aborts in-flight runs, waits for them and ignores later registers', async () => {
        const c = manualClock();
        const s = new BackgroundScheduler({ clock: c.clock });
        let aborted = false;
        let settled = false;
        s.register({
            id: 'long', when: { after: 0 },
            run: signal => new Promise<void>(resolve => {
                signal.addEventListener('abort', () => { aborted = true; setTimeout(() => { settled = true; resolve(); }, 5); });
            }),
        });
        s.register({ id: 'later', when: { after: 1_000 }, run: () => {} });
        await c.advance(0);
        await s.shutdown();
        expect(aborted).toBe(true);
        expect(settled).toBe(true);
        expect(c.pending()).toBe(0);
        s.register({ id: 'after-stop', when: { after: 1 }, run: () => {} });
        expect(s.has('after-stop')).toBe(false);
    });

    it('logs and survives a failing one-shot job', async () => {
        const c = manualClock();
        const s = new BackgroundScheduler({ clock: c.clock });
        s.register({ id: 'f', when: { after: 0 }, run: () => { throw new Error('nope'); } });
        await expect(c.advance(0)).resolves.toBeUndefined();
        expect(s.has('f')).toBe(false);
    });
});
