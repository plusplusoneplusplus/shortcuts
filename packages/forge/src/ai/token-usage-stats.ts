import type { TokenUsage } from '@plusplusoneplusplus/coc-agent-sdk';
import type { SerializedAIProcess } from './process-types';
import { estimateCopilotTokenCost } from './copilot-token-cost';
import { withDisplayedUsdCost } from './displayed-usd-cost';

export interface TokenUsageStatsEntry {
    date: string;                        // YYYY-MM-DD (UTC)
    byModel: Record<string, TokenUsage>; // model name → aggregated TokenUsage for that day
    dayTotal: TokenUsage;                // sum across all models for that day
}

export interface TokenUsageStatsResponse {
    entries: TokenUsageStatsEntry[];     // sorted by date DESC
    models: string[];                    // sorted (asc) deduplicated list of all models seen
    generatedAt: string;                 // new Date().toISOString() at call time
    totalDays: number;                   // entries.length
    /** IANA zone the days are in; absent = UTC. */
    timeZone?: string;
}

function emptyUsage(): TokenUsage {
    return {
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        totalTokens: 0,
        turnCount: 0,
        // cost and duration intentionally omitted (undefined)
    };
}

interface Accumulator {
    usage: TokenUsage;
    hasCost: boolean;
    hasDuration: boolean;
    hasActualUsdCost: boolean;
    hasEstimatedUsdCost: boolean;
    hasDisplayedUsdCost: boolean;
    hasCostBreakdown: boolean;
    pricingSources: Set<string>;
    displayedUsdCostSources: Set<NonNullable<TokenUsage['displayedUsdCostSource']>>;
    pricingUnavailable: boolean;
}

function newAccumulator(): Accumulator {
    return {
        usage: emptyUsage(),
        hasCost: false,
        hasDuration: false,
        hasActualUsdCost: false,
        hasEstimatedUsdCost: false,
        hasDisplayedUsdCost: false,
        hasCostBreakdown: false,
        pricingSources: new Set(),
        displayedUsdCostSources: new Set(),
        pricingUnavailable: false,
    };
}

/**
 * Repair stored usage recorded before Claude counts were normalized. Shared
 * usage counts the whole prompt in `inputTokens` (cache reads and writes
 * included), but older Claude records left the cache out, so their cached
 * count can exceed their input and their total undercounts. Records that are
 * already consistent come back unchanged.
 */
export function normalizeStoredTokenUsage(src: TokenUsage): TokenUsage {
    let usage = src;
    if (usage.cacheReadTokens > usage.inputTokens) {
        const inputTokens = usage.inputTokens + usage.cacheReadTokens + usage.cacheWriteTokens;
        usage = { ...usage, inputTokens, totalTokens: inputTokens + usage.outputTokens };
    }
    if (usage.totalTokens < usage.inputTokens + usage.outputTokens) {
        usage = { ...usage, totalTokens: usage.inputTokens + usage.outputTokens };
    }
    return usage;
}

function addToAccumulator(acc: Accumulator, stored: TokenUsage): void {
    const src = normalizeStoredTokenUsage(stored);
    acc.usage.inputTokens += src.inputTokens;
    acc.usage.outputTokens += src.outputTokens;
    acc.usage.cacheReadTokens += src.cacheReadTokens;
    acc.usage.cacheWriteTokens += src.cacheWriteTokens;
    acc.usage.totalTokens += src.totalTokens;
    acc.usage.turnCount += src.turnCount;

    if (src.cost !== undefined) {
        acc.hasCost = true;
        acc.usage.cost = (acc.usage.cost ?? 0) + src.cost;
    }
    if (src.duration !== undefined) {
        acc.hasDuration = true;
        acc.usage.duration = (acc.usage.duration ?? 0) + src.duration;
    }
    if (src.actualUsdCost !== undefined) {
        acc.hasActualUsdCost = true;
        acc.usage.actualUsdCost = (acc.usage.actualUsdCost ?? 0) + src.actualUsdCost;
    }
    if (src.estimatedUsdCost !== undefined) {
        acc.hasEstimatedUsdCost = true;
        acc.usage.estimatedUsdCost = (acc.usage.estimatedUsdCost ?? 0) + src.estimatedUsdCost;
    }
    if (src.displayedUsdCost !== undefined) {
        acc.hasDisplayedUsdCost = true;
        acc.usage.displayedUsdCost = (acc.usage.displayedUsdCost ?? 0) + src.displayedUsdCost;
    }
    if (src.costBreakdown !== undefined) {
        acc.hasCostBreakdown = true;
        const existing = acc.usage.costBreakdown ?? {
            inputUsd: 0,
            cachedInputUsd: 0,
            cacheWriteUsd: 0,
            outputUsd: 0,
        };
        acc.usage.costBreakdown = {
            inputUsd: existing.inputUsd + src.costBreakdown.inputUsd,
            cachedInputUsd: existing.cachedInputUsd + src.costBreakdown.cachedInputUsd,
            cacheWriteUsd: existing.cacheWriteUsd + src.costBreakdown.cacheWriteUsd,
            outputUsd: existing.outputUsd + src.costBreakdown.outputUsd,
        };
    }
    if (src.pricingSource !== undefined) {
        acc.pricingSources.add(src.pricingSource);
    }
    if (src.displayedUsdCostSource !== undefined) {
        acc.displayedUsdCostSources.add(src.displayedUsdCostSource);
    }
    if (src.pricingUnavailable) {
        acc.pricingUnavailable = true;
    }
}

function finalizeAccumulator(acc: Accumulator): TokenUsage {
    const result: TokenUsage = { ...acc.usage };
    if (!acc.hasCost) {
        delete result.cost;
    }
    if (!acc.hasDuration) {
        delete result.duration;
    }
    if (!acc.hasActualUsdCost) {
        delete result.actualUsdCost;
    }
    if (!acc.hasEstimatedUsdCost) {
        delete result.estimatedUsdCost;
    }
    if (acc.hasDisplayedUsdCost) {
        result.displayedUsdCostSource = acc.displayedUsdCostSources.size === 1
            ? Array.from(acc.displayedUsdCostSources)[0]
            : 'mixed';
    } else {
        delete result.displayedUsdCost;
        delete result.displayedUsdCostSource;
    }
    if (!acc.hasCostBreakdown) {
        delete result.costBreakdown;
    }
    if (acc.pricingSources.size > 0) {
        result.pricingSource = Array.from(acc.pricingSources).sort().join(', ');
    } else {
        delete result.pricingSource;
    }
    if (acc.pricingUnavailable) {
        result.pricingUnavailable = true;
    } else {
        delete result.pricingUnavailable;
    }
    return result;
}

function addEstimatedTokenCost(model: string, usage: TokenUsage): TokenUsage {
    const result: TokenUsage = { ...usage };
    const estimated = estimateCopilotTokenCost(model, result);
    if (!estimated) {
        result.pricingUnavailable = true;
        return withDisplayedUsdCost(result);
    }

    result.estimatedUsdCost = estimated.totalUsd;
    result.costBreakdown = {
        inputUsd: estimated.inputUsd,
        cachedInputUsd: estimated.cachedInputUsd,
        cacheWriteUsd: estimated.cacheWriteUsd,
        outputUsd: estimated.outputUsd,
    };
    result.pricingSource = estimated.pricingSource;
    return withDisplayedUsdCost(result);
}

/**
 * `YYYY-MM-DD` of `when` in `timeZone` (an IANA name such as
 * `America/Los_Angeles`), or in UTC when none is given or it is not valid.
 */
export function usageDay(when: string | number | Date, timeZone?: string): string {
    const date = new Date(when);
    if (timeZone) {
        try {
            // en-CA formats as YYYY-MM-DD.
            return new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(date);
        } catch {
            // Unknown zone: fall through to UTC.
        }
    }
    return date.toISOString().slice(0, 10);
}

/** True when `timeZone` is an IANA zone this runtime knows. */
export function isValidTimeZone(timeZone: string): boolean {
    try {
        new Intl.DateTimeFormat('en-US', { timeZone });
        return true;
    } catch {
        return false;
    }
}

/**
 * Model a process's usage is filed under. Chats run on a provider's own
 * default model record none; those are named after the provider rather than
 * lumped together as "unknown".
 */
export function usageModelKey(process: Pick<SerializedAIProcess, 'metadata'>): string {
    const model = process.metadata?.model;
    if (typeof model === 'string' && model.trim()) return model;
    const provider = process.metadata?.provider;
    if (typeof provider === 'string' && provider.trim()) return `${provider} (default model)`;
    return 'unknown';
}

export function aggregateTokenUsageStats(
    processes: SerializedAIProcess[],
    options?: { days?: number; timeZone?: string }
): TokenUsageStatsResponse {
    const now = Date.now();
    const cutoff = options?.days !== undefined ? now - options.days * 24 * 60 * 60 * 1000 : undefined;

    // Map<date, Map<model, Accumulator>>
    const byDate = new Map<string, Map<string, Accumulator>>();
    const allModels = new Set<string>();

    for (const process of processes) {
        if (!process.cumulativeTokenUsage) {
            continue;
        }

        const startMs = new Date(process.startTime).getTime();
        if (cutoff !== undefined && startMs < cutoff) {
            continue;
        }

        // Days follow the viewer's calendar when the request names a zone.
        const date = usageDay(process.startTime, options?.timeZone);
        const model = usageModelKey(process);

        allModels.add(model);

        if (!byDate.has(date)) {
            byDate.set(date, new Map());
        }
        const dateMap = byDate.get(date)!;

        if (!dateMap.has(model)) {
            dateMap.set(model, newAccumulator());
        }
        addToAccumulator(dateMap.get(model)!, process.cumulativeTokenUsage);
    }

    const entries: TokenUsageStatsEntry[] = [];

    for (const [date, modelMap] of byDate) {
        const byModel: Record<string, TokenUsage> = {};
        const dayAcc = newAccumulator();

        for (const [model, acc] of modelMap) {
            const finalized = addEstimatedTokenCost(model, finalizeAccumulator(acc));
            byModel[model] = finalized;
            addToAccumulator(dayAcc, finalized);
        }

        entries.push({
            date,
            byModel,
            dayTotal: finalizeAccumulator(dayAcc),
        });
    }

    entries.sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0));

    return {
        entries,
        models: Array.from(allModels).sort(),
        generatedAt: new Date().toISOString(),
        totalDays: entries.length,
        ...(options?.timeZone && isValidTimeZone(options.timeZone) ? { timeZone: options.timeZone } : {}),
    };
}

/** Several usage records added up (costs kept only when some record has them). */
export function sumTokenUsage(usages: Iterable<TokenUsage>): TokenUsage {
    const acc = newAccumulator();
    for (const usage of usages) addToAccumulator(acc, usage);
    return finalizeAccumulator(acc);
}

/** One chat's stored usage, with an estimated cost for its model. */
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
 * Usage of a set of chats (one project's), from each chat's stored
 * cumulative usage. Each chat is priced on its own model, then summed per
 * model and overall. Chats with no recorded usage are left out.
 */
export function aggregateChatUsage(
    processes: Array<Pick<SerializedAIProcess, 'id' | 'metadata' | 'cumulativeTokenUsage'>>,
): ChatUsageAggregate {
    const chats: ChatTokenUsage[] = [];
    const byModel = new Map<string, TokenUsage[]>();
    for (const process of processes) {
        if (!process.cumulativeTokenUsage) continue;
        const model = usageModelKey(process);
        const usage = addEstimatedTokenCost(model, sumTokenUsage([process.cumulativeTokenUsage]));
        chats.push({ id: process.id, model, usage });
        byModel.set(model, [...(byModel.get(model) ?? []), usage]);
    }
    chats.sort((a, b) => b.usage.totalTokens - a.usage.totalTokens);
    return {
        total: sumTokenUsage(chats.map(c => c.usage)),
        byModel: Object.fromEntries([...byModel].map(([model, usages]) => [model, sumTokenUsage(usages)])),
        chats,
    };
}
