/**
 * Project settings > Usage: what one project's chats used and produced (ProjectService.GetProjectUsage) for Last 7
 * days, Last 30 days or All time: totals, tokens by kind and model, and the threads that used the most, each opening
 * its chat.
 */

import { useEffect, useState } from 'react';
import { ProjectService, type GetProjectUsageResponse, type ProjectUsageThread } from '@plusplusoneplusplus/coc-api';
import { cn } from '../../ui';
import { createRpcClient, rpcTargetForBaseUrl } from '../../api/rpc';
import { getSpaCocClientErrorMessage } from '../../api/cocClient';
import { toTokenUsage } from '../../api/usageStats';
import { chatHash, projectHash, withPanelThread, type ShellProject } from './projectsModel';
import { locale, tr } from '../../../i18n';

const MUTED = 'text-[12px] text-ink-soft dark:text-ink-dark-soft';
const RANGES = [{ days: 7, label: tr('projects.last7Days') }, { days: 30, label: tr('projects.last30Days') }, { days: 0, label: tr('projects.allTime') }] as const;
/** Threads shown before "Show all". */
const TOP_THREADS = 10;

const TOKEN_UNITS = [{ size: 1e9, suffix: 'B' }, { size: 1e6, suffix: 'M' }, { size: 1e3, suffix: 'k' }] as const;

/** "950", "12.3k", "4.2M", "1.9B". */
export function formatTokens(n: number): string {
    for (const [i, unit] of TOKEN_UNITS.entries()) {
        if (n < unit.size) continue;
        const scaled = Number((n / unit.size).toFixed(1));
        // 999.96M rounds to 1000.0M: show it as 1.0B.
        if (scaled >= 1000 && i > 0) return `${(n / TOKEN_UNITS[i - 1].size).toFixed(1)}${TOKEN_UNITS[i - 1].suffix}`;
        return `${scaled.toFixed(1)}${unit.suffix}`;
    }
    return String(n);
}

const USD = new Intl.NumberFormat(locale, { minimumFractionDigits: 2, maximumFractionDigits: 2 });

/** "$1,103.29", "<$0.01", "" when there is no price. */
export function formatUsd(usd: number | undefined): string {
    if (usd === undefined) return '';
    return usd >= 0.01 || usd === 0 ? `$${USD.format(usd)}` : '<$0.01';
}

/** Share of `whole`: "<1%" for a small non-zero part, never "0%". */
export function formatShare(part: number, whole: number): string {
    if (!(whole > 0)) return '';
    const p = Math.round((part / whole) * 100);
    return p === 0 && part > 0 ? '<1%' : `${p}%`;
}

const DATE = new Intl.DateTimeFormat(locale, { month: 'short', day: 'numeric' });
const DATE_TIME = new Intl.DateTimeFormat(locale, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });

/** "Dec 3" (or "Dec 3, 2:05 PM" with `withTime`) for a usage row's start; "" when unknown. */
export function formatStartDate(seconds: bigint | undefined, withTime = false): string {
    return seconds ? (withTime ? DATE_TIME : DATE).format(new Date(Number(seconds) * 1000)) : '';
}

/**
 * The name each usage row shows. The project chat reads "Project chat"; a row whose name another row also uses gets
 * its start date (and time, when the date is shared too), so they can be told apart.
 */
export function usageThreadNames(threads: ReadonlyArray<Pick<ProjectUsageThread, 'chatId' | 'title' | 'projectChat' | 'startedAt'>>): Map<string, string> {
    const base = (t: Pick<ProjectUsageThread, 'title' | 'projectChat'>) => (t.projectChat ? tr('projects.projectChat') : t.title);
    const count = (keys: string[]) => keys.reduce((m, k) => m.set(k, (m.get(k) ?? 0) + 1), new Map<string, number>());
    const byName = count(threads.map(base));
    const byNameAndDate = count(threads.map(t => `${base(t)}\n${formatStartDate(t.startedAt?.seconds)}`));
    return new Map(threads.map(t => {
        const name = base(t);
        if (!t.projectChat && (byName.get(name) ?? 0) < 2) return [t.chatId, name];
        const date = formatStartDate(t.startedAt?.seconds);
        const sameDay = (byNameAndDate.get(`${name}\n${date}`) ?? 0) > 1;
        const when = formatStartDate(t.startedAt?.seconds, sameDay);
        return [t.chatId, when ? `${name} \u00b7 ${when}` : name];
    }));
}

/** Tokens of rows that have no price, so the estimated cost leaves them out. */
export function unpricedTokens(rows: ReadonlyArray<{ usage?: ProjectUsageThread['usage'] }>): number {
    return rows.reduce((n, r) => {
        const u = toTokenUsage(r.usage);
        return u.displayedUsdCost === undefined ? n + u.totalTokens : n;
    }, 0);
}

const NO_PRICE = tr('projects.noPrice');

function formatBytes(n: number): string {
    if (n >= 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
    if (n >= 1024) return `${(n / 1024).toFixed(1)} KB`;
    return `${n} B`;
}

/** The hash a usage row opens: the project chat in the center, any other thread in the panel. */
export function usageThreadHash(project: Pick<ShellProject, 'selectionId'>, thread: Pick<ProjectUsageThread, 'chatId' | 'projectChat' | 'linkId'>, linkChatId?: string): string {
    if (thread.projectChat) return chatHash(project.selectionId, thread.chatId);
    const threadId = !thread.linkId ? thread.chatId
        : linkChatId === undefined || linkChatId === thread.chatId ? `sandbox:${thread.linkId}` : `sandbox:${thread.linkId}:${thread.chatId}`;
    return withPanelThread(projectHash(project.selectionId), threadId);
}

export function ProjectUsageSection({ project, onClose }: { project: ShellProject; onClose: () => void }) {
    const [days, setDays] = useState<number>(30);
    const [usage, setUsage] = useState<GetProjectUsageResponse | null>(null);
    const [error, setError] = useState<string | null>(null);
    const [showAll, setShowAll] = useState(false);

    useEffect(() => {
        let live = true;
        setUsage(null);
        setError(null);
        createRpcClient(ProjectService, rpcTargetForBaseUrl(project.baseUrl)).getProjectUsage({ projectId: project.workspaceId, days })
            .then(next => { if (live) setUsage(next); })
            .catch(err => { if (live) setError(getSpaCocClientErrorMessage(err, tr('projects.couldNotLoadTheProjectUsage'))); });
        return () => { live = false; };
    }, [project.workspaceId, project.baseUrl, days]);

    const total = usage ? toTokenUsage(usage.total) : null;
    const threads = usage?.threads ?? [];
    const shown = showAll ? threads : threads.slice(0, TOP_THREADS);
    const names = usageThreadNames(threads);
    const unpriced = unpricedTokens(threads);
    const hasProjectChat = threads.some(t => t.projectChat);
    // Columns with no value in any row are left out, so the names get the width.
    const showPrs = threads.some(t => t.pullRequests > 0);
    const showLines = threads.some(t => t.linesAdded > 0 || t.linesRemoved > 0);
    const showArtifacts = threads.some(t => t.artifacts > 0);
    // The first chat of a link is its thread's own chat; later ones are other chats in that sandbox.
    const linkChat = new Map<string, string>();
    for (const t of [...threads].sort((a, b) => Number(a.startedAt?.seconds ?? 0n) - Number(b.startedAt?.seconds ?? 0n))) {
        if (t.linkId && !linkChat.has(t.linkId)) linkChat.set(t.linkId, t.chatId);
    }

    return (
        <div className="flex flex-col gap-3" data-testid="project-settings-usage">
            <div className="flex items-center justify-between gap-3">
                <h3 className="m-0 text-[14px] font-semibold">{tr('projects.usage')}</h3>
                <div role="group" aria-label={tr('projects.period')} className="flex rounded-lg border border-[#d4d4d4] p-0.5 dark:border-line-dark">
                    {RANGES.map(r => (
                        <button key={r.days} type="button" onClick={() => setDays(r.days)} aria-pressed={days === r.days}
                            data-testid={`project-usage-range-${r.days}`}
                            className={cn('tap-target rounded-md px-2.5 py-0.5 text-[12px]', days === r.days ? 'bg-[#ececec] font-semibold dark:bg-raised-dark' : 'text-ink-soft dark:text-ink-dark-soft')}>
                            {r.label}
                        </button>
                    ))}
                </div>
            </div>
            <p className={cn('m-0', MUTED)}>{tr('projects.wholeChatTotalsOfTheChats')}</p>
            {error && <div role="alert" className="text-[12px] text-[#dc2626]">{error}</div>}
            {!error && !usage && <div className={MUTED}>{tr('common.loading')}</div>}
            {usage && total && (
                <>
                    <div className="grid grid-cols-4 gap-2" data-testid="project-usage-totals">
                        <Stat label={tr('projects.tokens')} value={formatTokens(total.totalTokens)} />
                        <Stat label={tr('projects.estCost')} value={formatUsd(total.displayedUsdCost) || '—'}
                            note={unpriced > 0 ? tr('projects.excludesUnpricedTokensWithoutAKnown', { unpriced: formatTokens(unpriced) }) : undefined}
                            testId="project-usage-cost" />
                        <Stat label={tr('projects.threads')} value={String(usage.threadCount)} detail={hasProjectChat ? tr('projects.projectChat2') : undefined}
                            testId="project-usage-thread-count" />
                        <Stat label={tr('projects.pRsOpened')} value={String(usage.pullRequests)}
                            detail={usage.pullRequests > 0 ? tr('projects.mergedPullRequestsMerged', { mergedPullRequests: usage.mergedPullRequests }) : undefined} />
                    </div>
                    <div className={MUTED} data-testid="project-usage-kinds">
                        {tr('projects.inputInputTokensOutputOutputTokensCacheRead', { inputTokens: formatTokens(total.inputTokens), outputTokens: formatTokens(total.outputTokens), cacheReadTokens: formatTokens(total.cacheReadTokens), cacheWriteTokens: formatTokens(total.cacheWriteTokens), turnCount: total.turnCount })}
                        {usage.fileCount > 0 && <>{' '}{tr('projects.fileCountProjectFilesFileBytes', { fileCount: usage.fileCount, fileBytes: formatBytes(Number(usage.fileBytes)) })}</>}
                    </div>
                    {(usage.linesAdded > 0 || usage.linesRemoved > 0 || usage.artifacts > 0) && (
                        <div className={MUTED} data-testid="project-usage-output">
                            {[
                                usage.linesAdded > 0 || usage.linesRemoved > 0 ? tr('projects.linesAddedLinesInPRs', { linesAdded: formatLines(usage.linesAdded, usage.linesRemoved) }) : '',
                                usage.artifacts > 0 ? tr('projects.countArtifacts2', { count: usage.artifacts }) : '',
                            ].filter(Boolean).join(' · ')}
                        </div>
                    )}
                    {usage.uncountedServers.length > 0 && (
                        <div className="text-[12px] text-[#b45309] dark:text-[#f59e0b]" data-testid="project-usage-uncounted">
                            {tr('projects.uncountedServersNotCountedTheServerCould', { uncountedServers: usage.uncountedServers.join(', ') })}
                        </div>
                    )}
                    {usage.models.length > 0 && (
                        <section className="flex flex-col gap-1">
                            <h4 className="m-0 text-[13px] font-semibold">{tr('projects.byModel')}</h4>
                            <table className="w-full text-[12px]" data-testid="project-usage-models">
                                <tbody>
                                    {usage.models.map(m => {
                                        const u = toTokenUsage(m.usage);
                                        return (
                                            <tr key={m.model} className="border-t border-[#eee] dark:border-[#333]">
                                                <td className="py-1 pr-2">{m.model}</td>
                                                <td className="py-1 pr-2 text-right tabular-nums">{formatTokens(u.totalTokens)}</td>
                                                <td className="py-1 pr-2 text-right tabular-nums">{formatShare(u.totalTokens, total.totalTokens)}</td>
                                                <Cost usd={u.displayedUsdCost} />
                                            </tr>
                                        );
                                    })}
                                </tbody>
                            </table>
                        </section>
                    )}
                    <section className="flex flex-col gap-1">
                        <h4 className="m-0 text-[13px] font-semibold">{tr('projects.byThread')}</h4>
                        {threads.length === 0 ? <div className={MUTED}>{tr('projects.noChatsUsedTokensInThis')}</div> : (
                            <table className="w-full text-[12px]" data-testid="project-usage-threads">
                                <thead>
                                    <tr className={MUTED}>
                                        <th className="py-1 pr-2 text-left font-normal">{tr('projects.thread')}</th>
                                        <th className={NUM_HEAD}>{tr('projects.tokens')}</th>
                                        <th className={NUM_HEAD}>{tr('projects.share')}</th>
                                        {showPrs && <th className={NUM_HEAD}>{tr('projects.pRs')}</th>}
                                        {showLines && <th className={NUM_HEAD}>{tr('projects.lines')}</th>}
                                        {showArtifacts && <th className={NUM_HEAD}>{tr('projects.artifacts')}</th>}
                                        <th className="w-px whitespace-nowrap py-1 text-right font-normal">{tr('projects.cost')}</th>
                                    </tr>
                                </thead>
                                <tbody>
                                    {shown.map(t => {
                                        const u = toTokenUsage(t.usage);
                                        const name = names.get(t.chatId) ?? t.title;
                                        const where = t.serverLabel ? tr('projects.onServerLabel', { serverLabel: t.serverLabel }) : '';
                                        return (
                                            <tr key={`${t.serverId}:${t.chatId}`} className="border-t border-[#eee] dark:border-[#333]" data-testid="project-usage-thread">
                                                <td className="max-w-0 py-1 pr-2">
                                                    <div className="flex min-w-0 items-baseline">
                                                        <a href={usageThreadHash(project, t, t.linkId ? linkChat.get(t.linkId) : undefined)} onClick={onClose}
                                                            className="min-w-0 truncate text-accent no-underline hover:underline dark:text-accent-dark"
                                                            title={[t.projectChat ? `${name}: ${t.title}` : name, where].filter(Boolean).join(' ')}
                                                            data-testid="project-usage-thread-name">
                                                            {name}
                                                        </a>
                                                        {/* whitespace-pre keeps the leading space and "on ubuntu-arm" on one line. */}
                                                        {where && <span className={cn('shrink-0 whitespace-pre', MUTED)} data-testid="project-usage-thread-server">{` ${where}`}</span>}
                                                    </div>
                                                </td>
                                                <td className={NUM}>{formatTokens(u.totalTokens)}</td>
                                                <td className={NUM}>{formatShare(u.totalTokens, total.totalTokens)}</td>
                                                {showPrs && (
                                                    <td className={NUM} title={t.pullRequests ? tr('projects.mergedPullRequestsOfPullRequestsMerged', { mergedPullRequests: t.mergedPullRequests, pullRequests: t.pullRequests }) : undefined}>
                                                        {t.pullRequests ? <>{t.pullRequests}{t.mergedPullRequests > 0 && <span className={MUTED}>{' '}{tr('projects.mergedPullRequestsMerged2', { mergedPullRequests: t.mergedPullRequests })}</span>}</> : ''}
                                                    </td>
                                                )}
                                                {showLines && <td className={NUM}>{t.linesAdded || t.linesRemoved ? formatLines(t.linesAdded, t.linesRemoved) : ''}</td>}
                                                {showArtifacts && <td className={NUM}>{t.artifacts || ''}</td>}
                                                <Cost usd={u.displayedUsdCost} />
                                            </tr>
                                        );
                                    })}
                                </tbody>
                            </table>
                        )}
                        {threads.length > TOP_THREADS && (
                            <button type="button" onClick={() => setShowAll(v => !v)} data-testid="project-usage-show-all"
                                className="self-start text-[12px] text-accent hover:underline dark:text-accent-dark">
                                {showAll ? tr('projects.showFewer') : tr('projects.showAllCountChats', { count: threads.length })}
                            </button>
                        )}
                    </section>
                </>
            )}
        </div>
    );
}

/** Numeric cells shrink to their content so the name column gets the free width. */
const NUM = 'w-px whitespace-nowrap py-1 pr-2 text-right tabular-nums';
const NUM_HEAD = 'w-px whitespace-nowrap py-1 pr-2 text-right font-normal';

/** A cost cell: the price, or "no price" when the model has none. */
function Cost({ usd }: { usd: number | undefined }) {
    return (
        <td className="w-px whitespace-nowrap py-1 text-right tabular-nums">
            {usd === undefined ? <span className={MUTED} title={tr('projects.noKnownPriceForThisModel')}>{NO_PRICE}</span> : formatUsd(usd)}
        </td>
    );
}

function Stat({ label, value, detail, note, testId }: { label: string; value: string; detail?: string; note?: string; testId?: string }) {
    return (
        <div className="rounded-lg border border-[#e5e5e5] px-3 py-2 dark:border-line-dark" data-testid={testId}>
            <div className={MUTED}>{label}</div>
            <div className="text-[16px] font-semibold tabular-nums">
                {value}{detail && <span className={cn('ml-1 text-[12px] font-normal', MUTED)}>{detail}</span>}
            </div>
            {note && <div className={cn('mt-0.5 text-[11px] leading-tight', MUTED)} data-testid={testId ? `${testId}-note` : undefined}>{note}</div>}
        </div>
    );
}

/** "+1.2k −40" for lines added and removed. */
export function formatLines(added: number, removed: number): string {
    const n = (v: number) => (v >= 1000 ? `${(v / 1000).toFixed(v >= 10_000 ? 0 : 1)}k` : String(v));
    return `+${n(added)} \u2212${n(removed)}`;
}
