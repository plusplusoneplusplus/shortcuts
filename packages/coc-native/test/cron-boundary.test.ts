/**
 * N-API boundary tests for cron expressions.
 *
 * Parsing, descriptions and next-fire times are pinned against the
 * TypeScript they replaced by `rust/core/tests/cron.rs`. What is only
 * testable here is the crossing: `null` for no match, thrown messages,
 * epoch milliseconds in and out, and the wrapper following `process.env.TZ`.
 */

import { afterEach, describe, expect, it } from 'vitest';

import {
    describeCron,
    inspectCron,
    loadNativeCron,
    localTimeZone,
    nativeCronStatus,
    nextCronTime,
    validateCronExpression,
} from '../src/cron';

const savedTz = process.env.TZ;
afterEach(() => {
    if (savedTz === undefined) delete process.env.TZ;
    else process.env.TZ = savedTz;
});

describe('cron capability', () => {
    it('reports the capability as loaded', () => {
        expect(nativeCronStatus().loaded).toBe(true);
    });

    it('refuses every wrong expression with its reason', () => {
        const cases: Array<[string, string]> = [
            ['0 25 * * *', 'Hour must be 0 to 23'],
            ['61 * * * *', 'Minute must be 0 to 59'],
            ['0 9 * * 5-1', 'goes backwards'],
            ['0 9 31 2 *', 'never exists'],
            ['*/0 * * * *', 'step must be 1 or more'],
            ['* *', 'got 2'],
            ['', 'five fields'],
            ['abc', 'five fields'],
            ['@daily', '@daily'],
        ];
        for (const [expr, reason] of cases) {
            expect(() => validateCronExpression(expr), expr).toThrow(`Invalid cron expression: `);
            expect(() => validateCronExpression(expr), expr).toThrow(reason);
            expect(inspectCron(expr).error, expr).toContain(reason);
        }
    });

    it('accepts names in any case, in ranges and lists, and ranges that end on Sunday', () => {
        for (const expr of ['0 9 * * MON', '0 9 * * mon-fri', '0 9 * * SAT,sun', '0 9 * * FRI-SUN', '0 9 * * 5-7', '0 9 1 jan-MAR *']) {
            expect(validateCronExpression(expr), expr).toBeUndefined();
            expect(inspectCron(expr).error, expr).toBeNull();
        }
    });

    it('treats named and numeric week wraparound alike', () => {
        for (const expr of ['0 9 * * 5-1', '0 9 * * SAT-MON', '0 9 1 11-2 *', '0 9 1 NOV-FEB *', '0 22-6 * * *']) {
            expect(inspectCron(expr).error, expr).toContain('goes backwards');
        }
        expect(inspectCron('0 9 * * SAT-MON').error).toContain('SAT-6,0-MON');
        for (const expr of ['0 9 * * 5-6,0-1', '0 9 * * FRI-SAT,SUN-MON', '0 9 * * SAT-6,0-MON', '0 9 1 NOV-DEC,JAN-FEB *']) {
            expect(inspectCron(expr).error, expr).toBeNull();
        }
    });

    it('needs a next run within a year: 29 February only while it is still ahead and inside that year', () => {
        process.env.TZ = 'UTC';
        const at = (expr: string, iso: string) => inspectCron(expr, new Date(iso)).error;
        const leap = '0 9 29 2 *';
        // The run is 2028-02-29 09:00 UTC; the horizon edge is 366 days before it.
        expect(at(leap, '2028-02-29T08:59:00Z')).toBeNull();
        expect(at(leap, '2027-02-28T09:01:00Z')).toBeNull();
        for (const iso of ['2027-02-28T08:59:00Z', '2026-12-24T12:00:00Z', '2028-02-29T09:00:00Z', '2028-02-29T09:01:00Z', '2028-03-01T12:00:00Z']) {
            expect(at(leap, iso), iso).toContain('within the next year');
        }
        for (const iso of ['2026-12-24T12:00:00Z', '2028-02-29T08:59:00Z']) {
            expect(at('0 9 30 2 *', iso)).toContain('never exists');
            expect(at('0 9 31 2 *', iso)).toContain('never exists');
        }
    });

    it('judges the horizon in the zone it is given, not the machine zone', () => {
        process.env.TZ = 'UTC';
        // 09:00 on 29 Feb 2028 is 09:00Z in UTC and 20:00Z on the 28th in Auckland (UTC+13).
        // One hour past the UTC horizon, only Auckland still has the run inside the year.
        const now = new Date(Date.UTC(2028, 1, 29, 9, 0) - 366 * 86_400_000 - 3_600_000);
        expect(inspectCron('0 9 29 2 *', now, 'UTC').error).toContain('within the next year');
        expect(inspectCron('0 9 29 2 *', now, 'Pacific/Auckland').error).toBeNull();
        expect(nextCronTime('0 9 29 2 *', now, 'Pacific/Auckland')?.toISOString()).toBe('2028-02-28T20:00:00.000Z');
    });

    it('inspects without throwing: a wrong expression keeps its text and has no next run', () => {
        const bad = inspectCron('0 25 * * *', new Date(0));
        expect(bad).toMatchObject({ error: 'Hour must be 0 to 23', description: '0 25 * * *' });
        expect(bad.next).toBeNull();
        const good = inspectCron('0 9 * * MON', new Date(0));
        expect(good.error).toBeNull();
        expect(good.description).toBe('Mon at 09:00');
        expect(good.next).toBeInstanceOf(Date);
        expect(() => inspectCron('', new Date(0))).not.toThrow();
    });

    it('still reads a stored expression it would no longer accept', () => {
        expect(() => nextCronTime('* * *', new Date(0))).toThrow('expected 5 fields, got 3');
        expect(nextCronTime('0 25 * * *', new Date(0))).toBeNull();
    });

    it('returns null when nothing matches within a year', () => {
        expect(nextCronTime('0 0 30 2 *', new Date(0))).toBeNull();
        expect(loadNativeCron().nextCronTimeMs('0 0 30 2 *', 0, 'UTC')).toBeNull();
    });

    it('rejects a non-finite instant', () => {
        expect(() => loadNativeCron().nextCronTimeMs('* * * * *', Number.NaN, 'UTC')).toThrow('not finite');
    });

    it('works in the zone process.env.TZ names', () => {
        const after = new Date(Date.UTC(2025, 0, 1, 12, 0, 0));
        process.env.TZ = 'Asia/Tokyo';
        expect(localTimeZone()).toBe('Asia/Tokyo');
        expect(nextCronTime('0 9 * * *', after)?.toISOString()).toBe('2025-01-02T00:00:00.000Z');
        process.env.TZ = 'America/New_York';
        expect(nextCronTime('0 9 * * *', after)?.toISOString()).toBe('2025-01-01T14:00:00.000Z');
    });

    it('skips a wall time a DST gap removes, as the TypeScript did', () => {
        process.env.TZ = 'America/New_York';
        // 02:30 does not exist on 2025-03-09: the walk reaches 03:00 and moves to the next day.
        const after = new Date(Date.UTC(2025, 2, 9, 6, 0, 0));
        expect(nextCronTime('30 2 * * *', after)?.toISOString()).toBe('2025-03-10T06:30:00.000Z');
    });

    it('treats an unknown zone as UTC', () => {
        expect(loadNativeCron().nextCronTimeMs('0 9 * * *', 0, 'Not/AZone')).toBe(9 * 3_600_000);
    });

    it('describes common shapes and echoes the rest', () => {
        expect(describeCron('30 8,17 * * 1,5')).toBe('Mon, Fri at 08:30, 17:30');
        expect(describeCron('0 9-17 * * 1-5')).toBe('0 9-17 * * 1-5');
    });
});
