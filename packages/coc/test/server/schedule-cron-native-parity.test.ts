/**
 * Live parity between the server's native cron functions and the TypeScript
 * they replaced, which coc-shared still ships for the browser. Descriptions
 * are the server's alone now (coc-native `describe_cron`, pinned in
 * `rust/core/tests/cron.rs`).
 *
 * coc-native's `rust/core/tests/cron.rs` pins a fixed golden corpus; this
 * draws random expressions and instants and switches `process.env.TZ`
 * (which Node applies to `Date` and `Intl` immediately), so a drift in either
 * implementation, or between the binary's tz database and Node's, shows here.
 */

import { afterAll, describe, expect, it } from 'vitest';
import * as ts from '@plusplusoneplusplus/coc-shared/coc';
import { inspectCron, nextCronTime, validateCronExpression } from '../../src/server/schedule/schedule-manager';

const ZONES = ['UTC', 'America/New_York', 'Europe/London', 'Australia/Lord_Howe', 'Asia/Kolkata', 'America/Santiago'];
const FIELD_PARTS = [
    ['*', '*/5', '*/15', '0', '30', '0,30', '10-20', '0-59/7', '59', '5/10', '-0'],
    ['*', '*/2', '*/6', '0', '1', '2', '9', '9,17', '1-3', '0-23/5', '23'],
    ['*', '1', '15', '29', '31', '1-7', '1,15', '*/10'],
    ['*', '1', '2', '3', '6', '10', '11', '12', '3,10,11', '*/3'],
    ['*', '0', '1', '5', '6', '1-5', '0,6', '7'],
];

function seeded(seed: number): () => number {
    let state = seed >>> 0;
    return () => {
        state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
        return state / 2 ** 32;
    };
}

const savedTz = process.env.TZ;
afterAll(() => {
    if (savedTz === undefined) delete process.env.TZ;
    else process.env.TZ = savedTz;
});

describe('native cron parity with coc-shared cron-utils', () => {
    it.each(ZONES)('nextCronTime matches in %s', zone => {
        process.env.TZ = zone;
        const random = seeded(zone.length * 7919);
        const pick = <T,>(items: readonly T[]) => items[Math.floor(random() * items.length)];
        const from = Date.UTC(2024, 0, 1);
        const span = Date.UTC(2027, 0, 1) - from;
        for (let i = 0; i < 300; i++) {
            const expr = FIELD_PARTS.map(pick).join(' ');
            const after = new Date(from + Math.floor(random() * span));
            const expected = ts.nextCronTime(expr, after);
            expect(nextCronTime(expr, after)?.getTime() ?? null, `${zone} ${expr} after ${after.toISOString()}`)
                .toBe(expected?.getTime() ?? null);
        }
    });

    it('a saved form the check refuses keeps the run the scheduler reads, and the shown next run agrees', () => {
        process.env.TZ = 'UTC';
        const now = new Date('2026-12-24T05:00:00Z');
        for (const [expr, next] of [
            ['0/15 * * * *', '2026-12-24T06:00:00.000Z'],
            ['1,60 * * * *', '2026-12-24T05:01:00.000Z'],
            ['0 9 * * 1,8', '2026-12-28T09:00:00.000Z'],
        ] as const) {
            expect(() => validateCronExpression(expr), expr).toThrow();
            const report = inspectCron(expr, now, 'UTC');
            expect(report.error, expr).not.toBeNull();
            expect(report.stillRuns, expr).toBe(true);
            // What scheduleNextRun arms is what the automation shows.
            expect(report.next?.toISOString(), expr).toBe(next);
            expect(nextCronTime(expr, now, 'UTC')?.toISOString(), expr).toBe(next);
        }
        const zero = inspectCron('*/0 * * * *', now, 'UTC');
        expect(zero.stillRuns).toBe(false);
        expect(zero.next).toBeNull();
    });

    it('validation refuses everything the old parser refused, and wrong values too', () => {
        const random = seeded(42);
        const pick = <T,>(items: readonly T[]) => items[Math.floor(random() * items.length)];
        for (let i = 0; i < 500; i++) {
            const fields = FIELD_PARTS.map(pick);
            const expr = fields.slice(0, 3 + Math.floor(random() * 4)).join(' ');
            let expected: string | null = null;
            try { ts.parseCron(expr); } catch (error) { expected = (error as Error).message; }
            let actual: string | null = null;
            try { validateCronExpression(expr); } catch (error) { actual = (error as Error).message; }
            // Stricter than the old parser, which let unknown words and out-of-range values through.
            if (expected !== null) expect(actual, expr).not.toBeNull();
            if (actual !== null) expect(actual, expr).toMatch(/^Invalid cron expression: /);
        }
    });
});
