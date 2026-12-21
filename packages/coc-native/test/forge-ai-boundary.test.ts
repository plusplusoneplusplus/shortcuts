/**
 * N-API boundary tests for forge's AI helpers.
 *
 * `rust/core/tests/forge_ai.rs` pins the Rust core against the TypeScript it
 * replaced. This replays the same golden through the wrapper, so the
 * crossing (null vs absent values, the key record in request order, `days`,
 * `generatedAt`, the caller's own items vs sliced copies) is checked as
 * callers see it.
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import {
    aggregateTurnPerformance,
    deferSteeringCuts,
    isTurnPerformanceGroupBy,
    loadNativeForgeAi,
    TURN_PERFORMANCE_GROUP_BY_VALUES,
    type TurnPerformanceEvent,
    type TurnPerformanceGroupBy,
} from '../src/forge-ai';

/* eslint-disable @typescript-eslint/no-explicit-any */
const golden: any = JSON.parse(
    readFileSync(join(__dirname, '..', 'rust', 'core', 'tests', 'fixtures', 'forge_ai', 'golden.json'), 'utf8'),
);
const events = golden.events as TurnPerformanceEvent[];

function subsetOf(count: number): TurnPerformanceEvent[] {
    if (count === events.length) return events;
    if (count === 1) return events.slice(0, 1);
    if (count === 0) return [];
    return events.filter(e => e.status !== 'completed');
}

afterEach(() => {
    vi.useRealTimers();
});

describe('forge AI capability', () => {
    it('lists the same group-by dimensions natively and in TypeScript', () => {
        expect(loadNativeForgeAi().turnPerformanceGroupByValues()).toEqual([...TURN_PERFORMANCE_GROUP_BY_VALUES]);
        expect(golden.groupByValues).toEqual([...TURN_PERFORMANCE_GROUP_BY_VALUES]);
        expect(isTurnPerformanceGroupBy('day')).toBe(true);
        expect(isTurnPerformanceGroupBy('Day')).toBe(false);
    });

    it('aggregates turn performance like forge did, key records in request order', () => {
        vi.useFakeTimers({ toFake: ['Date'] });
        vi.setSystemTime(Date.UTC(2026, 11, 21, 12));
        for (const row of golden.perf) {
            const subset = subsetOf(row.count);
            expect(subset).toHaveLength(row.count);
            const { generatedAt, ...result } = aggregateTurnPerformance(subset, {
                groupBy: row.groupBy ?? undefined,
                days: 7,
            });
            expect(generatedAt).toBe('2026-12-21T12:00:00.000Z');
            const label = JSON.stringify(row.groupBy);
            expect(result, label).toEqual(row.result);
            result.groups.forEach((group, i) => expect(Object.keys(group.key), label).toEqual(Object.keys(row.result.groups[i].key)));
        }
    });

    it('echoes days as null when unbounded and throws for an unknown dimension', () => {
        expect(aggregateTurnPerformance([]).days).toBeNull();
        expect(() => aggregateTurnPerformance([], { groupBy: ['bogus' as TurnPerformanceGroupBy] })).toThrow('Invalid groupBy "bogus"');
    });

    it('cuts steered replies like forge did, reusing the caller\'s items', () => {
        for (const row of golden.cuts) {
            const timeline = row.timeline as Array<{ type: string; content?: string }>;
            const out = deferSteeringCuts(timeline);
            expect(out).not.toBe(timeline);
            const actual = out.map(item => {
                const from = timeline.indexOf(item);
                return from !== -1 ? { from, content: null } : { from: -1, content: item.content };
            });
            const expected = row.out.map((o: any) => (o.content === null ? o : { from: -1, content: o.content }));
            expect(actual, JSON.stringify(timeline)).toEqual(expected);
            // A sliced copy keeps the rest of its source item.
            out.forEach((item, i) => {
                if (row.out[i].content !== null) expect({ ...item, content: undefined }).toEqual({ ...timeline[row.out[i].from], content: undefined });
            });
        }
    });
});
