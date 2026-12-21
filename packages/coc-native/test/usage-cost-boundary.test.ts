/**
 * N-API boundary tests for token usage cost.
 *
 * `rust/core/tests/usage_cost.rs` pins the Rust core against the TypeScript
 * it replaced. This replays the same golden through the wrapper, so the
 * crossing (optional fields, `NaN` counts, `byModel` records in first-seen
 * key order, `generatedAt`, thrown errors) is checked as callers see it.
 * Fields inside one usage record come back in napi's struct order, not the
 * order forge assigned them; nothing reads that order, so values are
 * compared deeply and only the `byModel` model order is checked by key.
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import {
    aggregateChatUsage,
    aggregateTokenUsageStats,
    computeConversationCostEstimate,
    estimateCopilotTokenCost,
    loadNativeUsageCost,
    normalizeCopilotModelId,
    sumTokenUsage,
    type UsageProcess,
} from '../src/usage-cost';

/* eslint-disable @typescript-eslint/no-explicit-any */
const golden: any = JSON.parse(
    readFileSync(join(__dirname, '..', 'rust', 'core', 'tests', 'fixtures', 'usage_cost', 'golden.json'), 'utf8'),
);

/** JSON round trip: drops `undefined` fields the way the golden's writer did. */
const json = (value: unknown): unknown => (value === undefined ? null : JSON.parse(JSON.stringify(value)));

afterEach(() => {
    vi.useRealTimers();
});

describe('usage cost capability', () => {
    it('loads', () => {
        expect(typeof loadNativeUsageCost().estimateCopilotTokenCost).toBe('function');
    });

    it('normalizes model names like forge did', () => {
        for (const row of golden.modelIds) {
            expect(normalizeCopilotModelId(row.name), row.name).toBe(row.priced ?? row.normalized);
        }
    });

    it('prices usage like forge did, undefined for an unpriced model', () => {
        for (const row of golden.costs) {
            const cost = estimateCopilotTokenCost(row.model, row.usage);
            expect(json(cost), row.model).toEqual(row.cost);
            if (row.cost === null) expect(cost).toBeUndefined();
        }
    });

    it('estimates conversations like forge did', () => {
        for (const row of golden.conversations) {
            expect(json(computeConversationCostEstimate(row.turns, row.defaultModel))).toEqual(row.estimate ?? null);
        }
        expect(computeConversationCostEstimate(undefined)).toBeUndefined();
    });

    it('aggregates daily stats like forge did, keys in the same order', () => {
        vi.useFakeTimers({ toFake: ['Date'] });
        vi.setSystemTime(golden.stats.now);
        for (const row of golden.stats.cases) {
            const { generatedAt, ...result } = aggregateTokenUsageStats(golden.stats.processes as UsageProcess[], row.options);
            const label = JSON.stringify(row.options);
            expect(generatedAt).toBe(new Date(golden.stats.now).toISOString());
            expect(json(result), label).toEqual(row.result);
            expect(Object.keys(result), label).toEqual(Object.keys(row.result));
            result.entries.forEach((entry, i) => expect(Object.keys(entry.byModel), label).toEqual(Object.keys(row.result.entries[i].byModel)));
        }
    });

    it('throws RangeError for a start time that does not parse', () => {
        const usage = { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 2, turnCount: 1 };
        expect(() => aggregateTokenUsageStats([{ id: 'x', startTime: 'not a date', cumulativeTokenUsage: usage }])).toThrow(RangeError);
    });

    it('aggregates chats and sums like forge did', () => {
        const chats = aggregateChatUsage(golden.stats.processes as UsageProcess[]);
        expect(json(chats)).toEqual(golden.stats.chats);
        expect(Object.keys(chats.byModel)).toEqual(Object.keys(golden.stats.chats.byModel));
        expect(chats.chats.map(chat => chat.id)).toEqual(golden.stats.chats.chats.map((chat: any) => chat.id));
        expect(json(sumTokenUsage([]))).toEqual(golden.stats.sumEmpty);
    });
});
