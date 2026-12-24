/**
 * Token usage cost, run natively (`rust/core/src/usage_cost/`): the Copilot
 * per-token price table, turn and conversation cost estimates, and the usage
 * totals behind the admin stats view and project usage. Was forge's
 * `ai/copilot-*`, `displayed-usd-cost`, `conversation-cost-estimate` and
 * `token-usage-stats`; the results are the same to the last bit.
 *
 * This file only reads the fields Rust needs off the caller's records and
 * builds the old shapes (`byModel` records in first-seen order,
 * `generatedAt`).
 */

import { loadNativeAddon, nativeAddonStatus, NativeAddonLoadError } from './loader';
import type * as Bindings from './native-bindings';
import type { TokenUsage } from './generated-agent-contract';
import type { StoredTokenUsageTurn } from './sqlite';

/** The slice of the addon this capability needs. */
export interface NativeUsageCostAddon {
    estimateCopilotTokenCost: typeof Bindings.estimateCopilotTokenCost;
    normalizeCopilotModelId: typeof Bindings.normalizeCopilotModelId;
    computeConversationCostEstimate: typeof Bindings.computeConversationCostEstimate;
    aggregateTokenUsageStats: typeof Bindings.aggregateTokenUsageStats;
    aggregateChatUsage: typeof Bindings.aggregateChatUsage;
    sumTokenUsage: typeof Bindings.sumTokenUsage;
}

function isUsageCostAddon(addon: unknown): addon is NativeUsageCostAddon {
    const candidate = addon as Partial<NativeUsageCostAddon> | null;
    return typeof candidate?.estimateCopilotTokenCost === 'function'
        && typeof candidate.normalizeCopilotModelId === 'function'
        && typeof candidate.computeConversationCostEstimate === 'function'
        && typeof candidate.aggregateTokenUsageStats === 'function'
        && typeof candidate.aggregateChatUsage === 'function'
        && typeof candidate.sumTokenUsage === 'function';
}

let cached: NativeUsageCostAddon | undefined;

/** Required usage cost capability; a missing or stale addon is a hard error. */
export function loadNativeUsageCost(): NativeUsageCostAddon {
    if (cached) return cached;
    const addon = loadNativeAddon();
    if (isUsageCostAddon(addon)) return (cached = addon);
    throw new NativeAddonLoadError(
        `@plusplusoneplusplus/coc-native: ${nativeAddonStatus().binaryPath} loaded but does not export the usage cost capability.\n` +
            'Rebuild it with `npm run build:native -w packages/coc-native`.',
    );
}

/** USD per billing category at a model's Copilot rates. */
export type CopilotTokenCostBreakdown = Bindings.CopilotTokenCostBreakdown;

/**
 * What `usage` costs on `modelId` at Copilot's published per-token rates
 * (model names such as `Claude Sonnet 4.6` or `gpt-5-3-codex-high` find
 * their row); `undefined` for a model without a price.
 */
export function estimateCopilotTokenCost(
    modelId: string,
    usage: { inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheWriteTokens: number },
): CopilotTokenCostBreakdown | undefined {
    const { inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens } = usage;
    return loadNativeUsageCost().estimateCopilotTokenCost(modelId, { inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens }) ?? undefined;
}

/** The price-table id for a model name. */
export function normalizeCopilotModelId(modelId: string): string {
    return loadNativeUsageCost().normalizeCopilotModelId(modelId);
}

export interface ConversationCostBreakdown {
    inputUsd: number;
    cachedInputUsd: number;
    cacheWriteUsd: number;
    outputUsd: number;
}

export interface ConversationCostEstimate {
    actualUsdCost?: number;
    estimatedUsdCost: number;
    displayedUsdCost?: number;
    displayedUsdCostSource?: 'native' | 'estimated' | 'mixed';
    costBreakdown: ConversationCostBreakdown;
    pricingSource?: string;
    unpricedTurnCount: number;
    pricingUnavailable: boolean;
}

/** The fields of a stored turn a cost reads. */
export interface CostTurn {
    role: string;
    model?: unknown;
    tokenUsage?: TokenUsage;
}

function usageInput(usage: unknown): Bindings.PartialTokenUsage | undefined {
    return usage && typeof usage === 'object' && !Array.isArray(usage) ? usage as Bindings.PartialTokenUsage : undefined;
}

/**
 * A conversation's cost: each assistant turn's usage priced at the model
 * active for it (the last model a user turn named, else `defaultModel`);
 * `undefined` when no turn has usage.
 */
export function computeConversationCostEstimate(
    turns: readonly CostTurn[] | undefined,
    defaultModel?: string,
): ConversationCostEstimate | undefined {
    const input: Bindings.CostTurnInput[] = (turns ?? []).map(turn => ({
        role: turn.role,
        model: typeof turn.model === 'string' ? turn.model : undefined,
        tokenUsage: usageInput(turn.tokenUsage),
    }));
    const estimate = loadNativeUsageCost().computeConversationCostEstimate(input, defaultModel);
    return estimate == null ? undefined : estimate as ConversationCostEstimate;
}

export interface TokenUsageStatsEntry {
    /** `YYYY-MM-DD` in the request's zone (UTC by default). */
    date: string;
    /** Model -> that day's usage, priced on the model. */
    byModel: Record<string, TokenUsage>;
    /** Sum across all models for that day. */
    dayTotal: TokenUsage;
}

export interface TokenUsageStatsResponse {
    /** Newest day first. */
    entries: TokenUsageStatsEntry[];
    /** Every model seen, sorted. */
    models: string[];
    generatedAt: string;
    totalDays: number;
    /** IANA zone the days are in; absent = UTC. */
    timeZone?: string;
}

/** The fields of a stored process usage totals read. */
export interface UsageProcess {
    id: string;
    startTime?: string | number | Date;
    metadata?: { model?: unknown; provider?: unknown } | Record<string, unknown>;
    cumulativeTokenUsage?: TokenUsage;
    usageTurns?: readonly UsageTurn[];
}

/** Usage and attribution fields read from one stored conversation turn. */
export interface UsageTurn {
    timestamp: string | number | Date;
    model?: unknown;
    provider?: unknown;
    tokenUsage?: unknown;
}

function records(processes: readonly UsageProcess[]): Bindings.UsageRecordInput[] {
    const out: Bindings.UsageRecordInput[] = [];
    for (const process of processes) {
        const usage = usageInput(process.cumulativeTokenUsage);
        const metadata = (process.metadata ?? {}) as { model?: unknown; provider?: unknown };
        const turns = (process.usageTurns ?? []).flatMap(turn => {
            const tokenUsage = usageInput(turn.tokenUsage);
            if (!tokenUsage) return [];
            const model = typeof turn.model === 'string' && turn.model.trim() ? turn.model : metadata.model;
            const provider = typeof turn.provider === 'string' && turn.provider.trim() ? turn.provider : metadata.provider;
            const timestampMs = turn.timestamp instanceof Date
                ? turn.timestamp.getTime()
                : typeof turn.timestamp === 'number' ? turn.timestamp : new Date(turn.timestamp).getTime();
            return [{
                timestampMs,
                model: typeof model === 'string' ? model : undefined,
                provider: typeof provider === 'string' ? provider : undefined,
                usage: tokenUsage,
            }];
        });
        if (!usage && turns.length === 0) continue;
        out.push({
            id: process.id,
            startMs: new Date(process.startTime as string).getTime(),
            model: typeof metadata.model === 'string' ? metadata.model : undefined,
            provider: typeof metadata.provider === 'string' ? metadata.provider : undefined,
            usage,
            turns,
        });
    }
    return out;
}

function byModel(rows: Bindings.ModelUsage[]): Record<string, TokenUsage> {
    const out: Record<string, TokenUsage> = {};
    for (const row of rows) out[row.model] = row.usage as TokenUsage;
    return out;
}

/**
 * Usage per day and model, for processes started in the last `days` (all
 * when absent), in `timeZone`'s calendar (UTC when absent or unknown). Each
 * day-model total is priced on its model. Throws `RangeError` for a
 * process whose start time does not parse, as `Date` did.
 */
export function aggregateTokenUsageStats(
    processes: readonly UsageProcess[],
    options?: { days?: number; timeZone?: string },
): TokenUsageStatsResponse {
    let stats: Bindings.UsageStatsTotals;
    try {
        stats = loadNativeUsageCost().aggregateTokenUsageStats(records(processes), options?.days, options?.timeZone, Date.now());
    } catch (error) {
        if (error instanceof Error && error.message === 'Invalid time value') throw new RangeError(error.message);
        throw error;
    }
    return {
        entries: stats.entries.map(entry => ({ date: entry.date, byModel: byModel(entry.byModel), dayTotal: entry.dayTotal as TokenUsage })),
        models: stats.models,
        generatedAt: new Date().toISOString(),
        totalDays: stats.entries.length,
        ...(stats.timeZone != null ? { timeZone: stats.timeZone } : {}),
    };
}

/** Usage records added up; a cost field is kept only when some record has it. */
export function sumTokenUsage(usages: Iterable<TokenUsage>): TokenUsage {
    const input: Bindings.PartialTokenUsage[] = [];
    for (const usage of usages) input.push(usageInput(usage) ?? {});
    return loadNativeUsageCost().sumTokenUsage(input) as TokenUsage;
}

/** One chat's stored usage, with turn costs priced on each turn's model. */
export interface ChatTokenUsage {
    id: string;
    model: string;
    usage: TokenUsage;
}

export interface ChatUsageAggregate {
    total: TokenUsage;
    /** Model -> usage, priced per model. */
    byModel: Record<string, TokenUsage>;
    /** Every chat with usage, most tokens first. */
    chats: ChatTokenUsage[];
}

/**
 * Usage of a set of chats (one project's): each chat priced on its own
 * model, then summed per model and overall. Chats with no recorded usage
 * are left out.
 */
export function aggregateChatUsage(processes: readonly UsageProcess[]): ChatUsageAggregate {
    const agg = loadNativeUsageCost().aggregateChatUsage(records(processes));
    return {
        total: agg.total as TokenUsage,
        byModel: byModel(agg.byModel),
        chats: agg.chats.map(chat => ({ id: chat.id, model: chat.model, usage: chat.usage as TokenUsage })),
    };
}
