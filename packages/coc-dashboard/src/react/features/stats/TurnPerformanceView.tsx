import React, { useState } from 'react';
import { useTurnPerformanceStats } from './hooks/useTurnPerformanceStats';
import type { TurnPerformanceGroup, TurnPerformanceGroupBy } from '@plusplusoneplusplus/coc-shared/coc';
import { tr } from '../../../i18n';

const DAY_OPTIONS = [
    { label: tr('models.last7Days'), value: 7 },
    { label: tr('models.last30Days'), value: 30 },
    { label: tr('models.last90Days'), value: 90 },
    { label: tr('models.allTime'), value: undefined },
] as const;

const DIMENSION_OPTIONS: Array<{ label: string; value: TurnPerformanceGroupBy }> = [
    { label: tr('models.byProvider'), value: 'provider' },
    { label: tr('models.byModel'), value: 'model' },
    { label: tr('models.byWorkspace'), value: 'workspace' },
    { label: tr('models.byKind'), value: 'kind' },
];

function fmtMs(v: number | null | undefined): string {
    if (v === null || v === undefined) return '—';
    if (v >= 10_000) return (v / 1000).toFixed(1) + 's';
    return Math.round(v) + 'ms';
}

function fmtTps(v: number | null | undefined): string {
    if (v === null || v === undefined) return '—';
    return v.toFixed(1);
}

function groupLabel(group: TurnPerformanceGroup): string {
    const values = Object.values(group.key ?? {});
    return values.length > 0 ? values.map(String).join(' · ') : 'all';
}

function excludedSummary(excluded: { nonCompleted: number; noFirstToken: number; noTokenUsage: number } | undefined): string | null {
    if (!excluded) return null;
    const parts = [
        excluded.nonCompleted > 0 ? tr('models.nonCompletedNotCompleted', { nonCompleted: excluded.nonCompleted }) : null,
        excluded.noFirstToken > 0 ? tr('models.noFirstTokenWithoutFirstToken', { noFirstToken: excluded.noFirstToken }) : null,
        excluded.noTokenUsage > 0 ? tr('models.noTokenUsageWithoutTokenUsage', { noTokenUsage: excluded.noTokenUsage }) : null,
    ].filter((p): p is string => p !== null);
    if (parts.length === 0) return null;
    return `Excluded: ${parts.join(', ')}`;
}

const thClass =
    'px-3 py-2 text-left font-semibold text-xs text-[#616161] dark:text-[#a0a0a0] ' +
    'uppercase border-b border-[#e0e0e0] dark:border-[#3c3c3c] whitespace-nowrap';

const tdClass = 'px-3 py-1.5 align-top whitespace-nowrap';

export function TurnPerformanceView() {
    const [days, setDays] = useState<number | undefined>(30);
    const [groupBy, setGroupBy] = useState<TurnPerformanceGroupBy>('provider');
    const [firstTurnOnly, setFirstTurnOnly] = useState(false);
    const { data, loading, error, reload } = useTurnPerformanceStats(days, groupBy, firstTurnOnly);

    // Tolerate a malformed/empty payload (`{}`) the same way UsageStatsView does.
    const groups = data?.groups ?? null;

    return (
        <div className="border-t border-[#e0e0e0] dark:border-[#3c3c3c]">
            {/* Controls bar */}
            <div className="flex items-center gap-3 px-4 py-2 border-b border-[#e0e0e0] dark:border-[#3c3c3c] flex-wrap">
                <span className="text-xs font-semibold uppercase text-[#616161] dark:text-[#a0a0a0]">
                    {tr('models.performance')}
                </span>

                <select
                    aria-label={tr('models.performanceDimension')}
                    value={groupBy}
                    onChange={e => setGroupBy(e.target.value as TurnPerformanceGroupBy)}
                    className="tap-target text-xs bg-[#ffffff] dark:bg-[#1e1e1e] text-[#1e1e1e] dark:text-[#cccccc] border border-[#d4d4d4] dark:border-[#3c3c3c] rounded px-2 py-1 cursor-pointer"
                >
                    {DIMENSION_OPTIONS.map(o => (
                        <option key={o.value} value={o.value}>
                            {o.label}
                        </option>
                    ))}
                </select>

                <select
                    aria-label={tr('models.performanceDayRange')}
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

                <label className="flex items-center gap-1.5 text-xs text-[#1e1e1e] dark:text-[#cccccc] cursor-pointer">
                    <input
                        type="checkbox"
                        checked={firstTurnOnly}
                        onChange={e => setFirstTurnOnly(e.target.checked)}
                    />
                    {tr('models.firstTurnOnly')}
                </label>

                <button
                    onClick={reload}
                    disabled={loading}
                    className="tap-target text-xs px-2 py-1 rounded border border-[#d4d4d4] dark:border-[#3c3c3c] bg-[#ffffff] dark:bg-[#1e1e1e] text-[#1e1e1e] dark:text-[#cccccc] hover:bg-[#f0f0f0] dark:hover:bg-[#2d2d2d] disabled:opacity-50"
                >
                    {tr('models.refreshPerformance')}
                </button>

                {data && (
                    <span className="text-xs text-[#616161] dark:text-[#a0a0a0] ml-auto">
                        {tr('models.totalEventsTurnsValue', { totalEvents: data.totalEvents, value: excludedSummary(data.excludedEvents) ? ` · ${excludedSummary(data.excludedEvents)}` : '' })}
                    </span>
                )}
            </div>

            {loading && (
                <div className="flex items-center justify-center py-8 text-[#616161] dark:text-[#a0a0a0] text-sm">
                    {tr('models.loadingPerformance')}
                </div>
            )}

            {!loading && error && (
                <div className="flex flex-col items-center justify-center gap-3 py-8">
                    <p className="text-[#d32f2f] dark:text-[#f48771] text-sm">{error}</p>
                    <button onClick={reload} className="text-xs underline text-[#5b4bdb] dark:text-[#8577f5]">
                        {tr('common.retry')}
                    </button>
                </div>
            )}

            {!loading && !error && groups && groups.length === 0 && (
                <p className="p-6 text-sm text-[#616161] dark:text-[#a0a0a0]">
                    {tr('models.noTurnMetricsRecordedYetMetrics')}
                </p>
            )}

            {!loading && !error && groups && groups.length > 0 && (
                <table className="w-full text-xs border-collapse">
                    <thead>
                        <tr>
                            <th className={thClass}>{tr('models.group')}</th>
                            <th className={thClass}>{tr('models.turns')}</th>
                            <th className={thClass}>{tr('models.ttftP50')}</th>
                            <th className={thClass}>{tr('models.ttftP90')}</th>
                            <th className={thClass}>{tr('models.ttftP99')}</th>
                            <th className={thClass}>{tr('models.tpsP50')}</th>
                            <th className={thClass}>{tr('models.tpsP90')}</th>
                            <th className={thClass}>{tr('models.tpsP99')}</th>
                        </tr>
                    </thead>
                    <tbody>
                        {groups.map((group, i) => (
                            <tr
                                key={JSON.stringify(group.key)}
                                className={`border-b border-[#e0e0e0] dark:border-[#3c3c3c] ${i % 2 === 0 ? '' : 'bg-[#f0f0f0] dark:bg-[#2d2d2d]'}`}
                            >
                                <td className={`${tdClass} text-[#1e1e1e] dark:text-[#cccccc] truncate max-w-[240px]`} title={groupLabel(group)}>
                                    {groupLabel(group)}
                                </td>
                                <td className={tdClass}>{group.turnCount}</td>
                                <td className={tdClass}>{fmtMs(group.ttftMs?.p50)}</td>
                                <td className={tdClass}>{fmtMs(group.ttftMs?.p90)}</td>
                                <td className={tdClass}>{fmtMs(group.ttftMs?.p99)}</td>
                                <td className={tdClass}>{fmtTps(group.tpsGeneration?.p50)}</td>
                                <td className={tdClass}>{fmtTps(group.tpsGeneration?.p90)}</td>
                                <td className={tdClass}>{fmtTps(group.tpsGeneration?.p99)}</td>
                            </tr>
                        ))}
                    </tbody>
                </table>
            )}
        </div>
    );
}
