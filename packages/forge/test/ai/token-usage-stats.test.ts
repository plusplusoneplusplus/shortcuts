import { describe, it, expect } from 'vitest';
import { aggregateTokenUsageStats, normalizeStoredTokenUsage, usageDay, usageModelKey } from '../../src/ai/token-usage-stats';
import type { SerializedAIProcess } from '../../src/ai/process-types';

function makeProcess(
    startTime: string,
    model: string | undefined,
    tokens: {
        inputTokens?: number;
        outputTokens?: number;
        cacheReadTokens?: number;
        cacheWriteTokens?: number;
        totalTokens?: number;
        turnCount?: number;
        cost?: number;
        actualUsdCost?: number;
        duration?: number;
    } | null = {}
): SerializedAIProcess {
    return {
        id: Math.random().toString(36).slice(2),
        promptPreview: '',
        fullPrompt: '',
        status: 'completed',
        startTime,
        metadata: model !== undefined ? { type: 'generic', model } : undefined,
        cumulativeTokenUsage: tokens === null ? undefined : {
            inputTokens: tokens.inputTokens ?? 10,
            outputTokens: tokens.outputTokens ?? 5,
            cacheReadTokens: tokens.cacheReadTokens ?? 0,
            cacheWriteTokens: tokens.cacheWriteTokens ?? 0,
            totalTokens: tokens.totalTokens ?? 15,
            turnCount: tokens.turnCount ?? 1,
            cost: tokens.cost,
            actualUsdCost: tokens.actualUsdCost,
            duration: tokens.duration,
        },
    } as SerializedAIProcess;
}

describe('aggregateTokenUsageStats', () => {
    it('1. empty input', () => {
        const result = aggregateTokenUsageStats([]);
        expect(result.entries).toEqual([]);
        expect(result.models).toEqual([]);
        expect(result.totalDays).toBe(0);
    });

    it('2. single process', () => {
        const proc = makeProcess('2024-06-01T10:00:00.000Z', 'gpt-4', {
            inputTokens: 100, outputTokens: 50, totalTokens: 150,
        });
        const result = aggregateTokenUsageStats([proc]);
        expect(result.entries).toHaveLength(1);
        expect(result.entries[0].date).toBe('2024-06-01');
        expect(result.entries[0].byModel['gpt-4']).toBeDefined();
        expect(result.entries[0].byModel['gpt-4'].inputTokens).toBe(100);
        expect(result.models).toEqual(['gpt-4']);
    });

    it('3. two processes, same day, same model — tokens are summed', () => {
        const p1 = makeProcess('2024-06-01T08:00:00.000Z', 'gpt-4', { inputTokens: 100, totalTokens: 100 });
        const p2 = makeProcess('2024-06-01T12:00:00.000Z', 'gpt-4', { inputTokens: 200, totalTokens: 200 });
        const result = aggregateTokenUsageStats([p1, p2]);
        expect(result.entries).toHaveLength(1);
        expect(result.entries[0].byModel['gpt-4'].inputTokens).toBe(300);
    });

    it('4. two processes, same day, different models — dayTotal sums both', () => {
        const p1 = makeProcess('2024-06-01T08:00:00.000Z', 'gpt-4', { inputTokens: 100, totalTokens: 100 });
        const p2 = makeProcess('2024-06-01T09:00:00.000Z', 'gpt-3.5', { inputTokens: 50, totalTokens: 50 });
        const result = aggregateTokenUsageStats([p1, p2]);
        expect(result.entries).toHaveLength(1);
        expect(Object.keys(result.entries[0].byModel)).toHaveLength(2);
        expect(result.entries[0].dayTotal.inputTokens).toBe(150);
    });

    it('5. two processes, different days — sorted DESC', () => {
        const p1 = makeProcess('2024-06-01T10:00:00.000Z', 'gpt-4', {});
        const p2 = makeProcess('2024-06-02T10:00:00.000Z', 'gpt-4', {});
        const result = aggregateTokenUsageStats([p1, p2]);
        expect(result.entries).toHaveLength(2);
        expect(result.entries[0].date).toBe('2024-06-02');
        expect(result.entries[1].date).toBe('2024-06-01');
    });

    it('files a chat on its provider default under the provider, not "unknown"', () => {
        const p = { ...makeProcess('2024-06-01T10:00:00.000Z', undefined, {}), metadata: { type: 'chat', provider: 'codex' } } as SerializedAIProcess;
        const result = aggregateTokenUsageStats([p]);
        expect(result.models).toEqual(['codex (default model)']);
        expect(usageModelKey({ metadata: { type: 'chat', provider: 'codex', model: 'gpt-6.1-sol' } } as SerializedAIProcess)).toBe('gpt-6.1-sol');
    });

    it('buckets days in the viewer time zone when one is given', () => {
        // 05:53Z on Dec 13 is the evening of Dec 12 in Los Angeles.
        const p = makeProcess('2026-12-13T05:53:00.000Z', 'gpt-4', {});
        expect(aggregateTokenUsageStats([p]).entries[0].date).toBe('2026-12-13');
        const local = aggregateTokenUsageStats([p], { timeZone: 'America/Los_Angeles' });
        expect(local.entries[0].date).toBe('2026-12-12');
        expect(local.timeZone).toBe('America/Los_Angeles');
    });

    it('falls back to UTC for an unknown time zone', () => {
        const p = makeProcess('2026-12-13T05:53:00.000Z', 'gpt-4', {});
        const result = aggregateTokenUsageStats([p], { timeZone: 'Not/AZone' });
        expect(result.entries[0].date).toBe('2026-12-13');
        expect(result.timeZone).toBeUndefined();
        expect(usageDay('2026-12-13T05:53:00.000Z')).toBe('2026-12-13');
        expect(usageDay('2026-12-13T05:53:00.000Z', 'Asia/Tokyo')).toBe('2026-12-13');
    });

    it('6. process with no metadata.model appears under "unknown"', () => {
        const p = makeProcess('2024-06-01T10:00:00.000Z', undefined, {});
        const result = aggregateTokenUsageStats([p]);
        expect(result.entries[0].byModel['unknown']).toBeDefined();
        expect(result.models).toContain('unknown');
    });

    it('7. options.days filters old processes', () => {
        const now = Date.now();
        const old = new Date(now - 8 * 24 * 60 * 60 * 1000).toISOString();
        const recent = new Date(now - 6 * 24 * 60 * 60 * 1000).toISOString();
        const pOld = makeProcess(old, 'gpt-4', { inputTokens: 999 });
        const pRecent = makeProcess(recent, 'gpt-4', { inputTokens: 10 });
        const result = aggregateTokenUsageStats([pOld, pRecent], { days: 7 });
        expect(result.entries).toHaveLength(1);
        expect(result.entries[0].byModel['gpt-4'].inputTokens).toBe(10);
    });

    it('8. cost is undefined when no process has cost', () => {
        const p = makeProcess('2024-06-01T10:00:00.000Z', 'gpt-4', { cost: undefined });
        const result = aggregateTokenUsageStats([p]);
        expect(result.entries[0].dayTotal.cost).toBeUndefined();
        expect(result.entries[0].byModel['gpt-4'].cost).toBeUndefined();
    });

    it('9. cost is summed when at least one process has cost', () => {
        const p1 = makeProcess('2024-06-01T08:00:00.000Z', 'gpt-4', { cost: 0.01 });
        const p2 = makeProcess('2024-06-01T09:00:00.000Z', 'gpt-4', { cost: undefined });
        const result = aggregateTokenUsageStats([p1, p2]);
        expect(result.entries[0].byModel['gpt-4'].cost).toBeCloseTo(0.01);
        expect(result.entries[0].dayTotal.cost).toBeCloseTo(0.01);
    });

    it('10. estimated USD token cost is summed by day and model', () => {
        const p1 = makeProcess('2024-06-01T08:00:00.000Z', 'gpt-5.5', {
            inputTokens: 1_000_000,
            outputTokens: 0,
            cacheReadTokens: 500_000,
            cacheWriteTokens: 0,
            totalTokens: 1_000_000,
        });
        const p2 = makeProcess('2024-06-01T09:00:00.000Z', 'claude-sonnet-4.6', {
            inputTokens: 1_000_000,
            outputTokens: 1_000_000,
            cacheReadTokens: 0,
            cacheWriteTokens: 100_000,
            totalTokens: 2_000_000,
        });

        const result = aggregateTokenUsageStats([p1, p2]);

        expect(result.entries[0].byModel['gpt-5.5'].estimatedUsdCost).toBeCloseTo(2.75);
        expect(result.entries[0].byModel['claude-sonnet-4.6'].estimatedUsdCost).toBeCloseTo(18.075);
        expect(result.entries[0].dayTotal.estimatedUsdCost).toBeCloseTo(20.825);
        expect(result.entries[0].dayTotal.costBreakdown?.cacheWriteUsd).toBeCloseTo(0.375);
        expect(result.entries[0].dayTotal.pricingSource).toContain('docs.github.com');
    });

    it('11. unknown models omit estimated USD token cost', () => {
        const p = makeProcess('2024-06-01T10:00:00.000Z', 'unknown-model', {});
        const result = aggregateTokenUsageStats([p]);

        expect(result.entries[0].byModel['unknown-model'].estimatedUsdCost).toBeUndefined();
        expect(result.entries[0].byModel['unknown-model'].costBreakdown).toBeUndefined();
        expect(result.entries[0].byModel['unknown-model'].pricingUnavailable).toBe(true);
        expect(result.entries[0].dayTotal.estimatedUsdCost).toBeUndefined();
        expect(result.entries[0].dayTotal.pricingUnavailable).toBe(true);
    });

    it('12. includes Claude Opus 4.8 in mixed-model day cost estimates', () => {
        const opus = makeProcess('2026-06-02T08:00:00.000Z', 'CLAUDE-OPUS-4.8', {
            inputTokens: 21_487_300,
            outputTokens: 97_100,
            cacheReadTokens: 21_000_000,
            cacheWriteTokens: 0,
            totalTokens: 21_584_400,
        });
        const sonnet = makeProcess('2026-06-02T09:00:00.000Z', 'CLAUDE-SONNET-4.6', {
            inputTokens: 761_300,
            outputTokens: 10_500,
            cacheReadTokens: 705_400,
            cacheWriteTokens: 0,
            totalTokens: 771_800,
        });
        const gpt = makeProcess('2026-06-02T10:00:00.000Z', 'GPT-5.5', {
            inputTokens: 11_248_700,
            outputTokens: 31_400,
            cacheReadTokens: 10_900_000,
            cacheWriteTokens: 0,
            totalTokens: 11_280_100,
        });
        const unknown = makeProcess('2026-06-02T11:00:00.000Z', 'UNKNOWN', {
            inputTokens: 477_700,
            outputTokens: 4_700,
            cacheReadTokens: 395_800,
            cacheWriteTokens: 0,
            totalTokens: 482_400,
        });

        const result = aggregateTokenUsageStats([opus, sonnet, gpt, unknown]);
        const entry = result.entries[0];

        expect(entry.byModel['CLAUDE-OPUS-4.8'].estimatedUsdCost).toBeCloseTo(15.364);
        expect(entry.byModel.UNKNOWN.estimatedUsdCost).toBeUndefined();
        expect(entry.byModel.UNKNOWN.pricingUnavailable).toBe(true);
        expect(entry.dayTotal.estimatedUsdCost).toBeCloseTo(24.03532);
        expect(entry.dayTotal.pricingUnavailable).toBe(true);
    });

    it('13. selects native USD for Claude and estimated USD for Codex in display totals', () => {
        const claude = makeProcess('2026-06-03T08:00:00.000Z', 'claude-sonnet-4.6', {
            inputTokens: 1_000_000,
            outputTokens: 1_000_000,
            cacheReadTokens: 0,
            cacheWriteTokens: 0,
            totalTokens: 2_000_000,
            cost: 99,
            actualUsdCost: 0.0123,
        });
        const codex = makeProcess('2026-06-03T09:00:00.000Z', 'gpt-5.3-codex', {
            inputTokens: 500_000,
            outputTokens: 100_000,
            cacheReadTokens: 100_000,
            cacheWriteTokens: 0,
            totalTokens: 600_000,
        });

        const result = aggregateTokenUsageStats([claude, codex]);
        const entry = result.entries[0];
        const codexEstimate = entry.byModel['gpt-5.3-codex'].estimatedUsdCost;

        expect(entry.byModel['claude-sonnet-4.6'].actualUsdCost).toBeCloseTo(0.0123);
        expect(entry.byModel['claude-sonnet-4.6'].estimatedUsdCost).toBeDefined();
        expect(entry.byModel['claude-sonnet-4.6'].displayedUsdCost).toBeCloseTo(0.0123);
        expect(entry.byModel['claude-sonnet-4.6'].displayedUsdCostSource).toBe('native');
        expect(codexEstimate).toBeDefined();
        expect(entry.byModel['gpt-5.3-codex'].actualUsdCost).toBeUndefined();
        expect(entry.byModel['gpt-5.3-codex'].displayedUsdCost).toBeCloseTo(codexEstimate!);
        expect(entry.byModel['gpt-5.3-codex'].displayedUsdCostSource).toBe('estimated');
        expect(entry.dayTotal.displayedUsdCost).toBeCloseTo(0.0123 + codexEstimate!);
        expect(entry.dayTotal.displayedUsdCostSource).toBe('mixed');
        expect(entry.dayTotal.cost).toBe(99);
    });
});

describe('stored usage recorded before Claude counts included the cache', () => {
    it('adds the cache back into input and total when cached exceeds input', () => {
        const day = new Date().toISOString();
        // Claude-style legacy row: input 6 (uncached only), 113,900 cache reads.
        const result = aggregateTokenUsageStats([
            makeProcess(day, 'claude-opus', { inputTokens: 6, outputTokens: 40, cacheReadTokens: 113_900, cacheWriteTokens: 100, totalTokens: 46 }),
        ]);
        const usage = result.entries[0].byModel['claude-opus'];
        expect(usage.inputTokens).toBe(114_006);
        expect(usage.totalTokens).toBe(114_046);
        expect(usage.cacheReadTokens).toBe(113_900);
    });

    it('leaves consistent rows alone and never reports total below input + output', () => {
        const ok = { inputTokens: 100, outputTokens: 5, cacheReadTokens: 80, cacheWriteTokens: 0, totalTokens: 105, turnCount: 1 };
        expect(normalizeStoredTokenUsage(ok)).toBe(ok);
        const short = normalizeStoredTokenUsage({ ...ok, inputTokens: 5_580_272, cacheReadTokens: 5_421_312, outputTokens: 22_860, totalTokens: 560_313 });
        expect(short.inputTokens).toBe(5_580_272);
        expect(short.totalTokens).toBe(5_603_132);
    });
});
