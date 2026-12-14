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

    it('throws the TypeScript parser messages', () => {
        expect(() => validateCronExpression('* *')).toThrow('Invalid cron expression: expected 5 fields, got 2');
        expect(() => validateCronExpression('*/0 * * * *')).toThrow('Invalid cron expression: step must be positive');
        expect(validateCronExpression('0 9 * * *')).toBeUndefined();
        expect(() => nextCronTime('* * *', new Date(0))).toThrow('expected 5 fields, got 3');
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
