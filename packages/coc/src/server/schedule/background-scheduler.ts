/**
 * One owner for server-side background timers.
 *
 * Each feature registers a job that says when it runs and what it does. The
 * scheduler arms the timer, re-arms recurring jobs, skips overlapping runs,
 * backs off after failures, and on `shutdown()` clears every timer, aborts
 * in-flight runs and waits for them to settle.
 *
 * Job ids are global, so callers namespace them (`cron:<id>`, `trigger:<id>`)
 * and use `cancelPrefix` / `reconcile` to manage a family of jobs.
 *
 * Connection-scoped timers (WebSocket and SSE heartbeats, terminals) don't
 * belong here.
 */

import { getLogger, LogCategory } from '@plusplusoneplusplus/coc-core';
import { trackWork } from '../logging/event-loop-watchdog';

/** setTimeout's 32-bit limit (~24.8 days). Longer delays re-arm in steps. */
const MAX_TIMEOUT_MS = 2_147_483_647;

export interface Clock {
    now(): number;
    setTimeout(callback: () => void, delayMs: number): unknown;
    clearTimeout(handle: unknown): void;
}

/** Reads the global timer functions at call time, so test fake timers apply. */
export const systemClock: Clock = {
    now: () => Date.now(),
    setTimeout: (callback, delayMs) => {
        const handle = setTimeout(callback, delayMs);
        // Background work must never keep the process alive on its own.
        (handle as { unref?: () => void }).unref?.();
        return handle;
    },
    clearTimeout: handle => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

export type JobWhen =
    /** Run once at an absolute time (ms since epoch or a Date). Past times run immediately. */
    | { at: number | Date }
    /** Run once after `after` ms. */
    | { after: number }
    /** Run repeatedly, `every` ms after the previous run settles. */
    | { every: number };

export interface JobSpec {
    id: string;
    when: JobWhen;
    run: (signal: AbortSignal) => void | Promise<void>;
    /** Re-checked when the timer fires. A disabled firing is skipped (a recurring job stays armed). */
    enabled?: () => boolean;
    /**
     * What to do when the timer fires while an earlier run of this id is still
     * going. `skip` (default) drops the firing; `allow` runs both, for callers
     * that guard overlap themselves.
     */
    overlap?: 'skip' | 'allow';
    /** Recurring jobs only: after a failure, wait base × 2^(failures − 1), capped at max, instead of `every`. */
    backoff?: { baseMs: number; maxMs: number };
}

interface JobState {
    spec: JobSpec;
    handle?: unknown;
    dueAt?: number;
    failures: number;
    running: number;
}

export interface BackgroundSchedulerOptions {
    clock?: Clock;
}

export class BackgroundScheduler {
    private readonly clock: Clock;
    private readonly jobs = new Map<string, JobState>();
    private readonly inflight = new Set<{ promise: Promise<void>; controller: AbortController }>();
    private stopped = false;

    constructor(options: BackgroundSchedulerOptions = {}) {
        this.clock = options.clock ?? systemClock;
    }

    now(): number {
        return this.clock.now();
    }

    /** Add or replace a job. Replacing cancels its pending timer; a run already in flight finishes. */
    register(spec: JobSpec): void {
        if (this.stopped) return;
        const previous = this.jobs.get(spec.id);
        if (previous) this.clearTimer(previous);
        const state: JobState = { spec, failures: 0, running: previous?.running ?? 0 };
        this.jobs.set(spec.id, state);
        this.arm(state, this.initialDelay(spec.when));
    }

    cancel(id: string): void {
        const state = this.jobs.get(id);
        if (!state) return;
        this.clearTimer(state);
        this.jobs.delete(id);
    }

    cancelPrefix(prefix: string): void {
        for (const id of [...this.jobs.keys()]) {
            if (id.startsWith(prefix)) this.cancel(id);
        }
    }

    /** Make the jobs under `prefix` exactly `specs`: cancel the rest, register these. */
    reconcile(prefix: string, specs: JobSpec[]): void {
        const keep = new Set(specs.map(spec => spec.id));
        for (const id of [...this.jobs.keys()]) {
            if (id.startsWith(prefix) && !keep.has(id)) this.cancel(id);
        }
        for (const spec of specs) this.register(spec);
    }

    has(id: string): boolean {
        return this.jobs.has(id);
    }

    /** When the job's timer is next due (ms since epoch), or undefined when it isn't armed. */
    nextRunAt(id: string): number | undefined {
        return this.jobs.get(id)?.dueAt;
    }

    ids(prefix = ''): string[] {
        return [...this.jobs.keys()].filter(id => id.startsWith(prefix));
    }

    /** Fire a job now instead of waiting for its timer, then continue its schedule. */
    async runNow(id: string): Promise<void> {
        const state = this.jobs.get(id);
        if (!state) return;
        this.clearTimer(state);
        await this.fire(state);
    }

    /** Clear every timer, abort in-flight runs and wait for them. Later `register` calls are ignored. */
    async shutdown(): Promise<void> {
        this.stopped = true;
        for (const state of this.jobs.values()) this.clearTimer(state);
        this.jobs.clear();
        const runs = [...this.inflight];
        for (const run of runs) run.controller.abort();
        await Promise.allSettled(runs.map(run => run.promise));
    }

    private initialDelay(when: JobWhen): number {
        if ('after' in when) return Math.max(0, when.after);
        if ('at' in when) {
            const at = when.at instanceof Date ? when.at.getTime() : when.at;
            return Number.isNaN(at) ? 0 : Math.max(0, at - this.clock.now());
        }
        return Math.max(0, when.every);
    }

    private arm(state: JobState, delayMs: number): void {
        state.dueAt = this.clock.now() + delayMs;
        this.armUntil(state, state.dueAt);
    }

    private armUntil(state: JobState, dueAt: number): void {
        const remaining = Math.max(0, dueAt - this.clock.now());
        const step = Math.min(remaining, MAX_TIMEOUT_MS);
        state.handle = this.clock.setTimeout(() => {
            state.handle = undefined;
            if (this.jobs.get(state.spec.id) !== state) return;
            if (step < remaining) {
                this.armUntil(state, dueAt);
                return;
            }
            void this.fire(state);
        }, step);
    }

    private clearTimer(state: JobState): void {
        if (state.handle !== undefined) this.clock.clearTimeout(state.handle);
        state.handle = undefined;
        state.dueAt = undefined;
    }

    private async fire(state: JobState): Promise<void> {
        const { spec } = state;
        const recurring = 'every' in spec.when;
        if (!recurring) this.jobs.delete(spec.id);
        state.dueAt = undefined;

        let succeeded = true;
        const skip = !this.isEnabled(spec)
            || ((spec.overlap ?? 'skip') === 'skip' && state.running > 0);
        if (!skip) succeeded = await this.execute(state);

        if (!recurring || this.stopped || this.jobs.get(spec.id) !== state || state.handle !== undefined) return;
        state.failures = succeeded ? 0 : state.failures + 1;
        const every = (spec.when as { every: number }).every;
        const delay = state.failures > 0 && spec.backoff
            ? Math.min(spec.backoff.baseMs * 2 ** (state.failures - 1), spec.backoff.maxMs)
            : every;
        this.arm(state, delay);
    }

    /** A job's `enabled` check; one that throws skips this run instead of rejecting the timer callback. */
    private isEnabled(spec: JobSpec): boolean {
        if (!spec.enabled) return true;
        try {
            return spec.enabled();
        } catch (error) {
            getLogger().warn(LogCategory.AI, `[BackgroundScheduler] enabled check for "${spec.id}" threw; skipping this run: ${error instanceof Error ? error.message : String(error)}`);
            return false;
        }
    }

    private async execute(state: JobState): Promise<boolean> {
        const controller = new AbortController();
        let succeeded = true;
        state.running += 1;
        const promise = (async () => {
            // Names the job in event-loop stall logs while it runs.
            const endWork = trackWork(`job ${state.spec.id}`);
            try {
                await state.spec.run(controller.signal);
            } catch (error) {
                succeeded = false;
                getLogger().warn(LogCategory.AI,
                    `[BackgroundScheduler] Job ${state.spec.id} failed: ${error instanceof Error ? error.message : String(error)}`);
            } finally {
                endWork();
                state.running -= 1;
            }
        })();
        const entry = { promise, controller };
        this.inflight.add(entry);
        try {
            await promise;
        } finally {
            this.inflight.delete(entry);
        }
        return succeeded;
    }
}
