/**
 * A recording stand-in for `BackgroundScheduler` used by the cron/trigger
 * tests. It never arms real timers. Jobs are keyed by id without the family
 * prefix (`cron:` / `trigger:`), so tests can keep talking about entry ids.
 *
 * - `set(id, callback, delayMs)` is called for every one-shot `{ after }` job registered.
 * - `cancel(id)` is called for every cancel; `clear()` for every `cancelPrefix`.
 * - `_fire(id)` runs a pending job's callback once, like its timer firing, and resolves when the run settles.
 */

import { vi } from 'vitest';
import type { BackgroundScheduler, JobSpec } from '../../src/server/schedule/background-scheduler';

export function createSchedulerStub(prefix: string, now: () => number = Date.now) {
    const timers = new Map<string, { callback: () => unknown; delayMs: number }>();
    const strip = (id: string) => (id.startsWith(prefix) ? id.slice(prefix.length) : id);
    const delayOf = (spec: JobSpec): number => {
        const when = spec.when as { after?: number; at?: number | Date; every?: number };
        if (when.after !== undefined) return Math.max(0, when.after);
        if (when.at !== undefined) return Math.max(0, +when.at - now());
        return when.every ?? 0;
    };
    const stub = {
        set: vi.fn((id: string, callback: () => unknown, delayMs: number) => {
            timers.set(id, { callback, delayMs });
        }),
        cancel: vi.fn((id: string) => { timers.delete(id); }),
        clear: vi.fn(() => timers.clear()),
        has: (id: string) => timers.has(id),
        _fire: async (id: string) => {
            const entry = timers.get(id);
            if (entry) { timers.delete(id); await entry.callback(); }
        },
        _delay: (id: string) => timers.get(id)?.delayMs,
        _timers: timers,
        /** The object to inject as the `scheduler` dependency. */
        scheduler: {
            now,
            register: (spec: JobSpec) => {
                stub.set(strip(spec.id), () => spec.run(new AbortController().signal), delayOf(spec));
            },
            cancel: (id: string) => stub.cancel(strip(id)),
            cancelPrefix: (p: string) => { if (p === prefix) stub.clear(); },
            has: (id: string) => timers.has(strip(id)),
        } as unknown as BackgroundScheduler,
    };
    return stub;
}
