/**
 * Token usage and turn performance over ServerService (GetTokenUsage,
 * GetTurnPerformance), aimed at the server behind the `CocClient` the caller
 * holds. Answers in the REST-era stats shapes so the stats views keep their
 * types.
 */

import { timestampDate, type Timestamp, type Value } from '@bufbuild/protobuf/wkt';
import { ServerService, type Distribution, type TokenUsage as TokenUsageMessage } from '@plusplusoneplusplus/coc-api';
import type { CocClient } from '@plusplusoneplusplus/coc-client';
import type { TokenUsageStatsQuery, TokenUsageStatsResponse, TurnPerformanceStatsQuery, TurnPerformanceStatsResponse } from '@plusplusoneplusplus/coc-shared/coc';
import { createRpcClient } from './rpc';

export interface UsageStatsApi {
    tokenUsage(query?: TokenUsageStatsQuery): Promise<TokenUsageStatsResponse>;
    turnPerformance(query?: TurnPerformanceStatsQuery): Promise<TurnPerformanceStatsResponse>;
}

type TokenUsage = TokenUsageStatsResponse['entries'][number]['dayTotal'];
type TurnDistribution = TurnPerformanceStatsResponse['groups'][number]['ttftMs'];

const iso = (t: Timestamp | undefined) => (t ? timestampDate(t) : new Date()).toISOString();

export function toTokenUsage(m: TokenUsageMessage | undefined): TokenUsage {
    const u = m ?? ({} as Partial<TokenUsageMessage>);
    return {
        inputTokens: Number(u.inputTokens ?? 0),
        outputTokens: Number(u.outputTokens ?? 0),
        cacheReadTokens: Number(u.cacheReadTokens ?? 0),
        cacheWriteTokens: Number(u.cacheWriteTokens ?? 0),
        totalTokens: Number(u.totalTokens ?? 0),
        turnCount: u.turnCount ?? 0,
        ...(u.cost !== undefined ? { cost: u.cost } : {}),
        ...(u.actualUsdCost !== undefined ? { actualUsdCost: u.actualUsdCost } : {}),
        ...(u.estimatedUsdCost !== undefined ? { estimatedUsdCost: u.estimatedUsdCost } : {}),
        ...(u.displayedUsdCost !== undefined ? { displayedUsdCost: u.displayedUsdCost } : {}),
        ...(u.displayedUsdCostSource ? { displayedUsdCostSource: u.displayedUsdCostSource as TokenUsage['displayedUsdCostSource'] } : {}),
        ...(u.costBreakdown ? {
            costBreakdown: {
                inputUsd: u.costBreakdown.inputUsd,
                cachedInputUsd: u.costBreakdown.cachedInputUsd,
                cacheWriteUsd: u.costBreakdown.cacheWriteUsd,
                outputUsd: u.costBreakdown.outputUsd,
            },
        } : {}),
        ...(u.pricingSource ? { pricingSource: u.pricingSource } : {}),
        ...(u.pricingUnavailable ? { pricingUnavailable: true } : {}),
        ...(u.durationMs !== undefined ? { duration: Number(u.durationMs) } : {}),
    } as TokenUsage;
}

const distribution = (d: Distribution | undefined): TurnDistribution => ({
    p50: d?.p50 ?? null, p90: d?.p90 ?? null, p99: d?.p99 ?? null,
    mean: d?.mean ?? null, min: d?.min ?? null, max: d?.max ?? null, n: d?.n ?? 0,
});

const keyValue = (v: Value): string | number => {
    switch (v.kind.case) {
        case 'numberValue': return v.kind.value;
        case 'stringValue': return v.kind.value;
        case 'boolValue': return String(v.kind.value);
        default: return '';
    }
};

export function usageStatsApi(client: Pick<CocClient, 'options'>): UsageStatsApi {
    const { baseUrl, apiBasePath, fetch } = client.options;
    const rpc = createRpcClient(ServerService, { apiBase: `${baseUrl ?? ''}${apiBasePath ?? '/api'}`, fetch });
    return {
        async tokenUsage(query = {}) {
            const res = await rpc.getTokenUsage({ days: query.days ?? 0, timeZone: query.tz ?? '' });
            return {
                entries: res.days.map(d => ({
                    date: d.date,
                    byModel: Object.fromEntries(Object.entries(d.byModel).map(([model, usage]) => [model, toTokenUsage(usage)])),
                    dayTotal: toTokenUsage(d.total),
                })),
                models: res.models,
                generatedAt: iso(res.generatedAt),
                totalDays: res.days.length,
                ...(res.timeZone ? { timeZone: res.timeZone } : {}),
            } as TokenUsageStatsResponse;
        },
        async turnPerformance(query = {}) {
            const groupBy = query.groupBy === undefined ? [] : Array.isArray(query.groupBy) ? query.groupBy : [query.groupBy];
            const res = await rpc.getTurnPerformance({
                days: query.days ?? 0, groupBy, firstTurnOnly: query.firstTurnOnly === true, chatId: query.processId ?? '',
            });
            return {
                groups: res.groups.map(g => ({
                    key: Object.fromEntries(Object.entries(g.key).map(([dim, v]) => [dim, keyValue(v)])),
                    turnCount: g.turnCount,
                    ttftMs: distribution(g.ttftMs),
                    tpsGeneration: distribution(g.tpsGeneration),
                    tpsWall: distribution(g.tpsWall),
                    outputTokens: Number(g.outputTokens),
                })),
                groupBy: res.groupBy,
                days: res.days ?? null,
                totalEvents: res.totalEvents,
                excludedEvents: {
                    nonCompleted: res.excludedNonCompleted,
                    noFirstToken: res.excludedNoFirstToken,
                    noTokenUsage: res.excludedNoTokenUsage,
                },
                generatedAt: iso(res.generatedAt),
            } as TurnPerformanceStatsResponse;
        },
    };
}
