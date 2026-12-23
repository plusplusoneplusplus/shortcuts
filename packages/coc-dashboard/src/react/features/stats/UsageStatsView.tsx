import React, { useState } from 'react';
import { useTokenUsageStats } from '../chat/hooks/useTokenUsageStats';
import { TurnPerformanceView } from './TurnPerformanceView';
import type { ClientTokenUsageStatsEntry, ClientTokenUsage } from '../../types/dashboard';
import { tr } from '../../../i18n';

const DAY_OPTIONS = [
    { label: tr('models.last7Days'), value: 7 },
    { label: tr('models.last30Days'), value: 30 },
    { label: tr('models.last90Days'), value: 90 },
    { label: tr('models.allTime'), value: undefined },
] as const;

function fmt(n: number): string {
    if (n >= 1_000_000) return (n / 1_000_000).toFixed(1) + 'M';
    if (n >= 1_000) return (n / 1_000).toFixed(1) + 'k';
    return String(n);
}

function fmtUsdCost(usd: number): string {
    if (usd >= 0.01) return '$' + usd.toFixed(2);
    return '$' + usd.toFixed(6).replace(/0+$/, '').replace(/\.$/, '');
}

function describeUsdCostSource(source: ClientTokenUsage['displayedUsdCostSource']): string {
    if (source === 'native') return tr('models.nativeReported');
    if (source === 'estimated') return tr('models.pricingEstimate');
    if (source === 'mixed') return tr('models.mixedNativeEstimate');
    return tr('models.unknownSource');
}

function combineUsdCostSource(
    a: ClientTokenUsage['displayedUsdCostSource'],
    b: ClientTokenUsage['displayedUsdCostSource']
): ClientTokenUsage['displayedUsdCostSource'] {
    if (!a) return b;
    if (!b) return a;
    return a === b ? a : 'mixed';
}

function addUsage(acc: ClientTokenUsage, usage: ClientTokenUsage): ClientTokenUsage {
    const costBreakdown = usage.costBreakdown
        ? {
            inputUsd: (acc.costBreakdown?.inputUsd ?? 0) + usage.costBreakdown.inputUsd,
            cachedInputUsd: (acc.costBreakdown?.cachedInputUsd ?? 0) + usage.costBreakdown.cachedInputUsd,
            cacheWriteUsd: (acc.costBreakdown?.cacheWriteUsd ?? 0) + usage.costBreakdown.cacheWriteUsd,
            outputUsd: (acc.costBreakdown?.outputUsd ?? 0) + usage.costBreakdown.outputUsd,
        }
        : acc.costBreakdown;

    return {
        inputTokens: acc.inputTokens + usage.inputTokens,
        outputTokens: acc.outputTokens + usage.outputTokens,
        cacheReadTokens: acc.cacheReadTokens + usage.cacheReadTokens,
        cacheWriteTokens: acc.cacheWriteTokens + usage.cacheWriteTokens,
        totalTokens: acc.totalTokens + usage.totalTokens,
        turnCount: acc.turnCount + usage.turnCount,
        cost:
            acc.cost !== undefined && usage.cost !== undefined
                ? acc.cost + usage.cost
                : acc.cost ?? usage.cost,
        estimatedUsdCost:
            acc.estimatedUsdCost !== undefined && usage.estimatedUsdCost !== undefined
                ? acc.estimatedUsdCost + usage.estimatedUsdCost
                : acc.estimatedUsdCost ?? usage.estimatedUsdCost,
        actualUsdCost:
            acc.actualUsdCost !== undefined && usage.actualUsdCost !== undefined
                ? acc.actualUsdCost + usage.actualUsdCost
                : acc.actualUsdCost ?? usage.actualUsdCost,
        displayedUsdCost:
            acc.displayedUsdCost !== undefined && usage.displayedUsdCost !== undefined
                ? acc.displayedUsdCost + usage.displayedUsdCost
                : acc.displayedUsdCost ?? usage.displayedUsdCost,
        displayedUsdCostSource: combineUsdCostSource(acc.displayedUsdCostSource, usage.displayedUsdCostSource),
        costBreakdown,
        pricingSource: acc.pricingSource ?? usage.pricingSource,
        pricingUnavailable: acc.pricingUnavailable || usage.pricingUnavailable,
    };
}

function sumUsage(entries: ClientTokenUsageStatsEntry[]): ClientTokenUsage {
    return entries.reduce(
        (acc, e) => addUsage(acc, e.dayTotal),
        { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 0, turnCount: 0 }
    );
}

function sumByModel(entries: ClientTokenUsageStatsEntry[], model: string): ClientTokenUsage | undefined {
    const rows = entries.filter(e => e.byModel[model]);
    if (rows.length === 0) return undefined;
    return rows.reduce(
        (acc, e) => addUsage(acc, e.byModel[model]),
        { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 0, turnCount: 0 }
    );
}

function buildTooltip(usage: ClientTokenUsage, showCostDetails: boolean): string {
    const displayedCost = showCostDetails && usage.displayedUsdCost !== undefined
        ? fmtUsdCost(usage.displayedUsdCost)
        : null;
    const displaySource = usage.displayedUsdCostSource ?? (usage.displayedUsdCost !== undefined ? 'estimated' : undefined);
    const pricingUnavailable = showCostDetails && displayedCost === null;
    const cachedInputTokens = usage.cacheReadTokens;
    const newInputTokens = Math.max(usage.inputTokens - cachedInputTokens - usage.cacheWriteTokens, 0);

    return [
        tr('models.inputTotalInputTokens', { inputTokens: usage.inputTokens.toLocaleString() }),
        tr('models.inputCachedReadCachedInputTokens', { cachedInputTokens: cachedInputTokens.toLocaleString() }),
        tr('models.inputNonCachedNewInputTokens', { newInputTokens: newInputTokens.toLocaleString() }),
        tr('models.cacheWriteCacheWriteTokens', { cacheWriteTokens: usage.cacheWriteTokens.toLocaleString() }),
        `Output:        ${usage.outputTokens.toLocaleString()}`,
        `Turns:         ${usage.turnCount}`,
        ...(showCostDetails && displayedCost ? [
            tr('models.displayedUsdDisplayedCostDisplaySource', { displayedCost, displaySource: describeUsdCostSource(displaySource) }),
        ] : []),
        ...(pricingUnavailable ? [tr('models.displayedUsdPricingUnavailable')] : []),
        ...(showCostDetails && usage.costBreakdown ? [
            tr('models.pricingTableEstimateEstimatedUsdCost', { estimatedUsdCost: fmtUsdCost(usage.estimatedUsdCost ?? 0) }),
            `  Input:        ${fmtUsdCost(usage.costBreakdown.inputUsd)}`,
            `  Cached input: ${fmtUsdCost(usage.costBreakdown.cachedInputUsd)}`,
            `  Cache write:  ${fmtUsdCost(usage.costBreakdown.cacheWriteUsd)}`,
            `  Output:       ${fmtUsdCost(usage.costBreakdown.outputUsd)}`,
        ] : []),
        ...(showCostDetails && usage.pricingUnavailable ? [tr('models.pricingUnavailableForSomeUsage')] : []),
        ...(showCostDetails && usage.pricingSource ? [tr('models.pricingSourcePricingSource', { pricingSource: usage.pricingSource })] : []),
    ].join('\n');
}

function UsageCell({
    usage,
    showCostDetails = false,
}: {
    usage: ClientTokenUsage;
    showCostDetails?: boolean;
}) {
    const displayedCost = showCostDetails && usage.displayedUsdCost !== undefined
        ? fmtUsdCost(usage.displayedUsdCost)
        : null;
    const pricingUnavailable = showCostDetails && displayedCost === null;
    const cachedInputTokens = usage.cacheReadTokens;
    const newInputTokens = Math.max(usage.inputTokens - cachedInputTokens - usage.cacheWriteTokens, 0);
    const tooltip = buildTooltip(usage, showCostDetails);

    return (
        <span title={tooltip} className="cursor-default inline-flex flex-col gap-0.5 leading-snug">
            <span>
                <span className="text-[#1e1e1e] dark:text-[#cccccc]">{tr('models.inputTokensTotal', { inputTokens: fmt(usage.inputTokens) })}</span>
                <span className="text-[#616161] dark:text-[#a0a0a0]">{' '}{tr('models.cachedInputTokensCached', { cachedInputTokens: fmt(cachedInputTokens) })}</span>
                <span className="text-[#616161] dark:text-[#a0a0a0]">{' '}{tr('models.newInputTokensNew', { newInputTokens: fmt(newInputTokens) })}</span>
            </span>
            <span>
                <span className="text-[#1e1e1e] dark:text-[#cccccc]">{tr('models.outputTokensOut', { outputTokens: fmt(usage.outputTokens) })}</span>
                <span className="text-[#616161] dark:text-[#a0a0a0]">{' '}{tr('models.cacheWriteTokensCacheWrite', { cacheWriteTokens: fmt(usage.cacheWriteTokens) })}</span>
                {displayedCost && (
                    // Some usage has no price, so the sum is a floor, not the total.
                    <span className="text-[#616161] dark:text-[#a0a0a0]">{' '}{tr('models.usdValue', { value: usage.pricingUnavailable ? tr('models.displayedCostUnpriced', { displayedCost }) : displayedCost })}</span>
                )}
                {pricingUnavailable && (
                    <span className="text-[#616161] dark:text-[#a0a0a0]">{' '}{tr('models.usdPricingUnavailable')}</span>
                )}
            </span>
        </span>
    );
}

const thClass =
    'px-3 py-2 text-left font-semibold text-xs text-[#616161] dark:text-[#a0a0a0] ' +
    'uppercase border-b border-[#e0e0e0] dark:border-[#3c3c3c] whitespace-nowrap';

const tdClass = 'px-3 py-1.5 align-top';

function DateGroupRow({
    entry,
    models,
    isEven,
}: {
    entry: ClientTokenUsageStatsEntry;
    models: string[];
    isEven: boolean;
}) {
    const modelsWithUsage = models.filter(m => entry.byModel[m]);
    const bgClass = isEven ? '' : 'bg-[#f0f0f0] dark:bg-[#2d2d2d]';

    return (
        <>
            {/* Day total summary row */}
            <tr className={`border-b border-[#e0e0e0] dark:border-[#3c3c3c] ${bgClass}`}>
                <td className="px-3 py-1.5 align-top font-mono text-[#1e1e1e] dark:text-[#cccccc] whitespace-nowrap" rowSpan={modelsWithUsage.length + 1}>
                    {entry.date}
                </td>
                <td className={`${tdClass} font-semibold text-[#1e1e1e] dark:text-[#cccccc]`}>
                    {tr('models.allModels')}
                </td>
                <td className={tdClass}>
                    <UsageCell usage={entry.dayTotal} showCostDetails />
                </td>
            </tr>
            {/* Per-model rows */}
            {modelsWithUsage.map(model => (
                <tr key={model} className={`border-b border-[#e0e0e0] dark:border-[#3c3c3c] ${bgClass}`}>
                    <td className={`${tdClass} text-[#616161] dark:text-[#a0a0a0] truncate max-w-[200px]`} title={model}>
                        {model}
                    </td>
                    <td className={tdClass}>
                        <UsageCell usage={entry.byModel[model]} showCostDetails />
                    </td>
                </tr>
            ))}
        </>
    );
}

export function UsageStatsView() {
    const [days, setDays] = useState<number | undefined>(30);
    const { data, loading, error, reload } = useTokenUsageStats(days);

    // A malformed/empty response (e.g. `{}` with no `entries`) must not crash the render — normalise to a nullable
    // array and gate every entries-dependent branch on it instead of on `data` truthiness.
    const entries = data?.entries ?? null;
    const grandTotal = entries ? sumUsage(entries) : null;

    return (
        <div className="flex flex-col h-full overflow-hidden bg-[#ffffff] dark:bg-[#1e1e1e] text-[#1e1e1e] dark:text-[#cccccc]">
            {/* Controls bar */}
            <div className="flex items-center gap-3 px-4 py-2 border-b border-[#e0e0e0] dark:border-[#3c3c3c] shrink-0 flex-wrap">
                <select
                    value={days ?? ''}
                    onChange={e => setDays(e.target.value === '' ? undefined : Number(e.target.value))}
                    className="tap-target text-xs bg-[#ffffff] dark:bg-[#1e1e1e] text-[#1e1e1e] dark:text-[#cccccc] border border-[#d4d4d4] dark:border-[#3c3c3c] rounded px-2 py-1 cursor-pointer"
                >
                    {DAY_OPTIONS.map(o => (
                        <option key={o.label} value={o.value ?? ''}>
                            {o.label}
                        </option>
                    ))}
                </select>

                <button
                    onClick={reload}
                    disabled={loading}
                    className="tap-target text-xs px-2 py-1 rounded border border-[#d4d4d4] dark:border-[#3c3c3c] bg-[#ffffff] dark:bg-[#1e1e1e] text-[#1e1e1e] dark:text-[#cccccc] hover:bg-[#f0f0f0] dark:hover:bg-[#2d2d2d] disabled:opacity-50"
                >
                    {tr('models.refresh')}
                </button>

                {data && (
                    <span className="text-xs text-[#616161] dark:text-[#a0a0a0] ml-auto">
                        {tr('models.generatedAtValue', { value: new Date(data.generatedAt).toLocaleString() })}
                    </span>
                )}
            </div>

            {/* Content area */}
            <div className="flex-1 overflow-auto">
                {loading && (
                    <div className="flex items-center justify-center h-full text-[#616161] dark:text-[#a0a0a0] text-sm">
                        {tr('common.loading')}
                    </div>
                )}

                {!loading && error && (
                    <div className="flex flex-col items-center justify-center h-full gap-3">
                        <p className="text-[#d32f2f] dark:text-[#f48771] text-sm">{error}</p>
                        <button onClick={reload} className="text-xs underline text-[#5b4bdb] dark:text-[#8577f5]">
                            {tr('common.retry')}
                        </button>
                    </div>
                )}

                {!loading && !error && entries && entries.length === 0 && (
                    <p className="p-6 text-sm text-[#616161] dark:text-[#a0a0a0]">
                        {tr('models.noTokenUsageDataFoundRun')}
                    </p>
                )}

                {!loading && !error && data && entries && entries.length > 0 && grandTotal && (
                    <table className="w-full text-xs border-collapse">
                        <thead className="sticky top-0 bg-[#ffffff] dark:bg-[#1e1e1e] z-10">
                            <tr>
                                <th className={thClass} style={{ width: '110px' }} data-testid="usage-date-header"
                                    title={data?.timeZone ? tr('models.daysInTimeZone', { timeZone: data.timeZone }) : tr('models.daysInUtc')}>
                                    {data?.timeZone ? tr('models.date') : tr('models.dateUtc')}
                                </th>
                                <th className={thClass} style={{ width: '200px' }}>{tr('common.model')}</th>
                                <th className={thClass}>{tr('models.tokens')}</th>
                            </tr>
                        </thead>
                        <tbody>
                            {entries.map((entry, i) => (
                                <DateGroupRow
                                    key={entry.date}
                                    entry={entry}
                                    models={data.models}
                                    isEven={i % 2 === 0}
                                />
                            ))}
                        </tbody>
                        <tfoot>
                            {/* Grand total row */}
                            <tr className="border-t-2 border-[#e0e0e0] dark:border-[#3c3c3c] font-semibold bg-[#ffffff] dark:bg-[#1e1e1e]">
                                <td className="px-3 py-1.5 align-top font-mono text-[#1e1e1e] dark:text-[#cccccc] whitespace-nowrap" rowSpan={data.models.length + 1}>
                                    {tr('models.total')}
                                </td>
                                <td className={`${tdClass} font-semibold text-[#1e1e1e] dark:text-[#cccccc]`}>
                                    {tr('models.allModels')}
                                </td>
                                <td className={tdClass}>
                                    <UsageCell usage={grandTotal} showCostDetails />
                                </td>
                            </tr>
                            {data.models.map(model => {
                                const total = sumByModel(entries, model);
                                return (
                                    <tr key={model} className="border-b border-[#e0e0e0] dark:border-[#3c3c3c] font-semibold bg-[#ffffff] dark:bg-[#1e1e1e]">
                                        <td className={`${tdClass} text-[#616161] dark:text-[#a0a0a0] truncate max-w-[200px]`} title={model}>
                                            {model}
                                        </td>
                                        <td className={tdClass}>
                                            {total ? (
                                                <UsageCell usage={total} showCostDetails />
                                            ) : (
                                                <span className="text-[#616161] dark:text-[#a0a0a0]">—</span>
                                            )}
                                        </td>
                                    </tr>
                                );
                            })}
                        </tfoot>
                    </table>
                )}

                <TurnPerformanceView />
            </div>
        </div>
    );
}
