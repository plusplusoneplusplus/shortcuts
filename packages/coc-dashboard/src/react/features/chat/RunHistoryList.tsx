import { useState, useEffect, useRef, useCallback } from 'react';
import { cn } from '../../ui';
import { useCocClient } from '../../repos/cloneRouting';
import { getCocClientFor } from '../../api/cocClient';
import { formatRelativeTime } from '../../utils/format';
import { describeRunTiming, type RunRecord } from '../schedules/scheduleTypes';
import { schedulesApi } from '../../api/automations';
import { startLiveRead } from '../../api/liveRead';
import { chatHash } from '../projects-shell/projectsModel';
import { tr } from '../../../i18n';

export const HISTORY_PAGE_SIZE = 20;

/** What started a run, as a short chip label. */
const RUN_TRIGGER_LABELS: Record<string, string> = {
    cron: tr('chat.timer'),
    api: 'API',
    event: tr('chat.repoEvent'),
    manual: tr('chat.byHand'),
};

function formatDuration(ms: number): string {
    if (ms < 1000) return `${ms}ms`;
    const s = Math.round(ms / 1000);
    if (s < 60) return `${s}s`;
    const m = Math.floor(s / 60);
    const rem = s % 60;
    return rem ? `${m}m ${rem}s` : `${m}m`;
}

interface RunHistoryListProps {
    runs: RunRecord[];
    scheduleId: string;
    wsId: string;
    baseUrl?: string;
    selectionId?: string;
    onRunNow: (scheduleId: string) => void;
    isRunning: boolean;
}

export function RunHistoryList({ runs: initialRuns, scheduleId, wsId, baseUrl, selectionId, onRunNow, isRunning }: RunHistoryListProps) {
    // Schedule run history loads from the selected clone's server.
    const workspaceClient = useCocClient(wsId);
    const cloneClient = baseUrl ? getCocClientFor(baseUrl) : workspaceClient;
    const [showOutputId, setShowOutputId] = useState<string | null>(null);
    const [history, setHistory] = useState<RunRecord[]>(initialRuns);
    const [historyPage, setHistoryPage] = useState(1);
    const [refreshing, setRefreshing] = useState(false);

    // Sync from parent (initial load / schedule change)
    useEffect(() => {
        setHistory(initialRuns);
        setHistoryPage(1);
    }, [initialRuns, scheduleId]);

    const refreshHistory = useCallback(async () => {
        setRefreshing(true);
        try {
            const history = await schedulesApi(cloneClient).history(wsId, scheduleId);
            setHistory(history);
        } catch { /* ignore */ }
        setRefreshing(false);
    }, [wsId, scheduleId, cloneClient]);

    // Auto-poll every 3s while any run is in-progress
    const hasRunning = history.some(r => r.status === 'running');
    useEffect(() => {
        if (!hasRunning) return;
        return startLiveRead({ read: refreshHistory, everyMs: 3000, readNow: false }).stop;
    }, [hasRunning, refreshHistory]);

    const visibleHistory = history.slice(0, historyPage * HISTORY_PAGE_SIZE);
    const hasMore = history.length > visibleHistory.length;

    return (
        <div data-testid="run-history">
            <div className="px-4 py-2.5 flex items-center justify-between bg-[#f6f8fa] dark:bg-[#252526] border-b border-[#d0d7de] dark:border-[#3c3c3c]">
                <span className="text-xs font-semibold text-[#1f2328] dark:text-[#cccccc]">
                    {tr('chat.runHistoryValue', { value: history.length > 0 ? ` (${history.length})` : '' })}
                </span>
                <button
                    className="text-[11px] text-[#5b4bdb] dark:text-[#4fc3f7] hover:underline disabled:opacity-50 flex items-center gap-1"
                    onClick={refreshHistory}
                    disabled={refreshing}
                    aria-label={tr('chat.refreshRunHistory')}
                    data-testid="refresh-history-btn"
                >
                    {refreshing ? tr('chat.refresh') : tr('chat.refresh2')}
                </button>
            </div>

            {history.length === 0 ? (
                <div className="px-4 py-5 text-center text-[11px] text-[#656d76] dark:text-[#848484]" data-testid="no-runs-empty">
                    {tr('chat.noRunsYet')}{' '}
                    <button
                        className="text-[#5b4bdb] dark:text-[#4fc3f7] hover:underline"
                        onClick={() => onRunNow(scheduleId)}
                        disabled={isRunning}
                        aria-label={tr('chat.runThisSchedule')}
                    >
                        {tr('chat.runNow')}
                    </button>
                </div>
            ) : (
                <div className="flex flex-col" data-testid="history-list">
                    {visibleHistory.map(run => {
                        const isExpanded = showOutputId === run.id;
                        const hasOutput = !!(run.stdout || run.stderr);
                        // "Missed at 1:00 AM: CoC was not running", or "Late: due at …" for a run that started late.
                        const timing = describeRunTiming(run);
                        const missed = run.status === 'missed';
                        return (
                            <div key={run.id} className="text-[11px] text-[#616161] dark:text-[#999] border-b border-[#eaeef2] dark:border-[#3c3c3c] last:border-b-0" data-testid={`run-row-${run.id}`}>
                                <div className="flex flex-wrap items-start gap-x-3 gap-y-1 px-4 py-2">
                                    {/* Status icon */}
                                    <span className="flex-shrink-0 text-center w-3 mt-[3px]" aria-label={tr('chat.runStatusStatus', { status: run.status })}>
                                        {run.status === 'completed' || run.status === 'success'
                                            ? <span className="inline-block w-2 h-2 rounded-full bg-[#1a7f37] dark:bg-[#3fb950]" />
                                            : run.status === 'failed'
                                                ? <span className="inline-block w-2 h-2 rounded-full bg-[#cf222e] dark:bg-[#f85149]" />
                                                : run.status === 'running'
                                                    ? <span className="inline-block w-3 h-3 border-2 border-[#5b4bdb] border-t-transparent rounded-full animate-spin" aria-label={tr('chat.running2')} />
                                                    : <span className="inline-block w-2 h-2 rounded-full bg-[#9a6700] dark:bg-amber-300" />}
                                    </span>
                                    <span className="min-w-0 flex-1 leading-tight" title={run.startedAt}>
                                        <span className="block text-[12px] text-[#1f2328] dark:text-[#cccccc]">
                                            {formatRelativeTime(run.startedAt)} · <span className="text-[#656d76] dark:text-[#848484]" data-testid={`iso-date-${run.id}`}>{run.startedAt.replace('T', ' ').replace(/\.\d+Z$/, '')}</span>
                                            <span className="ml-2 text-[#656d76] dark:text-[#848484]" data-testid={`run-status-${run.id}`}>{run.status}</span>
                                        </span>
                                        <span className="block mt-0.5 truncate" title={run.summary}>
                                            <span
                                                className="inline-block text-[10px] px-1.5 py-px mr-1.5 rounded-full bg-[#eaeef2] dark:bg-[#2a2a2a] text-[#1f2328] dark:text-[#cccccc] leading-4"
                                                data-testid={`run-trigger-${run.id}`}
                                            >
                                                {RUN_TRIGGER_LABELS[run.trigger] ?? run.trigger}
                                            </span>
                                            {run.summary && <span data-testid={`run-summary-${run.id}`}>{!missed && timing ? timing : run.summary}</span>}
                                        </span>
                                        {missed && timing
                                            ? <span className="block mt-0.5 text-[#9a6700] dark:text-amber-300" data-testid={`run-missed-${run.id}`}>{timing}</span>
                                            : run.error && <span className="block mt-0.5 text-[#cf222e] dark:text-red-400" data-testid={`run-error-${run.id}`}>{run.error}</span>}
                                    </span>
                                    <span className="text-right font-mono text-[11px] text-[#656d76] dark:text-[#848484] flex-shrink-0 mt-[2px] tabular-nums">
                                        {run.durationMs != null ? formatDuration(run.durationMs) : '—'}
                                    </span>
                                    <span className="text-right flex-shrink-0 mt-[2px] min-w-[44px]">
                                        {run.exitCode != null ? (
                                            <span className={cn(
                                                'font-mono text-[11px]',
                                                run.exitCode === 0
                                                    ? 'text-[#656d76] dark:text-[#848484]'
                                                    : 'text-[#cf222e] dark:text-red-400 font-medium'
                                            )} data-testid={`exit-code-${run.id}`}>
                                                {tr('chat.exitExitCode', { exitCode: run.exitCode })}
                                            </span>
                                        ) : null}
                                    </span>
                                    {/* Output toggle */}
                                    <span className="flex justify-end flex-shrink-0 mt-[1px] min-w-[60px]">
                                        {hasOutput ? (
                                            <button
                                                className="text-[11px] text-[#5b4bdb] dark:text-[#4fc3f7] hover:underline select-none leading-tight"
                                                onClick={() => setShowOutputId(isExpanded ? null : run.id)}
                                                aria-expanded={isExpanded}
                                                aria-label={isExpanded ? tr('chat.hideOutput') : tr('chat.showOutput')}
                                            >
                                                {isExpanded ? tr('chat.hideOutput') : tr('chat.output')}
                                            </button>
                                        ) : null}
                                    </span>
                                    {/* Chat link */}
                                    <span className="flex justify-center flex-shrink-0 mt-[1px] w-4">
                                        {run.processId ? (
                                            <a
                                                className="text-[#5b4bdb] dark:text-[#4fc3f7] hover:text-[#4a3bcc] leading-none"
                                                title={tr('chat.openRunChat')}
                                                aria-label={tr('chat.openRunChat')}
                                                data-testid={`run-chat-link-${run.id}`}
                                                href={chatHash(selectionId ?? wsId, run.processId)}
                                            >
                                                ↗
                                            </a>
                                        ) : null}
                                    </span>
                                </div>
                                {hasOutput && isExpanded && (
                                    <pre className="px-4 py-2 bg-[#eaeef2] dark:bg-[#1e1e1e] font-mono text-[11px] leading-relaxed whitespace-pre-wrap break-all overflow-y-auto max-h-48 border-t border-[#d8dee4] dark:border-[#3c3c3c]" data-testid={`output-block-${run.id}`}>
                                        {run.stdout && <span>{run.stdout}</span>}
                                        {run.stderr && <span className="text-red-400 block">{run.stderr}</span>}
                                    </pre>
                                )}
                            </div>
                        );
                    })}
                    {hasMore && (
                        <button
                            className="px-4 py-2 text-[11px] text-[#5b4bdb] dark:text-[#4fc3f7] hover:underline text-left"
                            onClick={() => setHistoryPage(p => p + 1)}
                            data-testid="load-more-history"
                        >
                            {tr('chat.loadMoreCountRemaining', { count: history.length - visibleHistory.length })}
                        </button>
                    )}
                </div>
            )}
        </div>
    );
}
