/**
 * Project settings > Usage: what one project's chats used and produced
 * (ProjectService.GetProjectUsage) for Last 7 days, Last 30 days or All
 * time: totals, tokens by kind and model, and the threads that used the most,
 * each opening its chat. Counts are whole-chat totals of the chats active in
 * the period.
 */

import { useEffect, useState } from 'react';
import { ProjectService, type GetProjectUsageResponse, type ProjectUsageThread } from '@plusplusoneplusplus/coc-api';
import { cn } from '../../ui';
import { createRpcClient, rpcTargetForBaseUrl } from '../../api/rpc';
import { getSpaCocClientErrorMessage } from '../../api/cocClient';
import { toTokenUsage } from '../../api/usageStats';
import { chatHash, projectHash, withPanelThread, type ShellProject } from './projectsModel';

const MUTED = 'text-[12px] text-[#616161] dark:text-[#a0a0a0]';
const RANGES = [{ days: 7, label: 'Last 7 days' }, { days: 30, label: 'Last 30 days' }, { days: 0, label: 'All time' }] as const;
/** Threads shown before "Show all". */
const TOP_THREADS = 10;

export function formatTokens(n: number): string {
    if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
    if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
    return String(n);
}

export function formatUsd(usd: number | undefined): string {
    if (usd === undefined) return '';
    return usd >= 0.01 || usd === 0 ? `$${usd.toFixed(2)}` : '<$0.01';
}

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
            .catch(err => { if (live) setError(getSpaCocClientErrorMessage(err, 'Could not load the project usage.')); });
        return () => { live = false; };
    }, [project.workspaceId, project.baseUrl, days]);

    const total = usage ? toTokenUsage(usage.total) : null;
    const threads = usage?.threads ?? [];
    const shown = showAll ? threads : threads.slice(0, TOP_THREADS);
    // The first chat of a link is its thread's own chat; later ones are other chats in that sandbox.
    const linkChat = new Map<string, string>();
    for (const t of [...threads].sort((a, b) => Number(a.startedAt?.seconds ?? 0n) - Number(b.startedAt?.seconds ?? 0n))) {
        if (t.linkId && !linkChat.has(t.linkId)) linkChat.set(t.linkId, t.chatId);
    }

    return (
        <div className="flex flex-col gap-3" data-testid="project-settings-usage">
            <div className="flex items-center justify-between gap-3">
                <h3 className="m-0 text-[14px] font-semibold">Usage</h3>
                <div role="group" aria-label="Period" className="flex rounded-lg border border-[#d4d4d4] p-0.5 dark:border-[#3c3c3c]">
                    {RANGES.map(r => (
                        <button key={r.days} type="button" onClick={() => setDays(r.days)} aria-pressed={days === r.days}
                            data-testid={`project-usage-range-${r.days}`}
                            className={cn('rounded-md px-2.5 py-0.5 text-[12px]', days === r.days ? 'bg-[#ececec] font-semibold dark:bg-[#2d2d2d]' : 'text-[#616161] dark:text-[#a0a0a0]')}>
                            {r.label}
                        </button>
                    ))}
                </div>
            </div>
            <p className={cn('m-0', MUTED)}>Whole-chat totals of the chats active in the period, threads on other servers included.</p>
            {error && <div role="alert" className="text-[12px] text-[#dc2626]">{error}</div>}
            {!error && !usage && <div className={MUTED}>Loading…</div>}
            {usage && total && (
                <>
                    <div className="grid grid-cols-4 gap-2" data-testid="project-usage-totals">
                        <Stat label="Tokens" value={formatTokens(total.totalTokens)} />
                        <Stat label="Est. cost" value={formatUsd(total.displayedUsdCost) || '—'} />
                        <Stat label="Threads" value={String(usage.threadCount)} />
                        <Stat label="PRs opened" value={String(usage.pullRequests)}
                            detail={usage.pullRequests > 0 ? `${usage.mergedPullRequests} merged` : undefined} />
                    </div>
                    <div className={MUTED} data-testid="project-usage-kinds">
                        Input {formatTokens(total.inputTokens)} · Output {formatTokens(total.outputTokens)} · Cache read {formatTokens(total.cacheReadTokens)} · Cache write {formatTokens(total.cacheWriteTokens)} · {total.turnCount} turns
                        {usage.fileCount > 0 && <> · {usage.fileCount} project files ({formatBytes(Number(usage.fileBytes))})</>}
                    </div>
                    {(usage.linesAdded > 0 || usage.linesRemoved > 0 || usage.artifacts > 0) && (
                        <div className={MUTED} data-testid="project-usage-output">
                            {[
                                usage.linesAdded > 0 || usage.linesRemoved > 0 ? `${formatLines(usage.linesAdded, usage.linesRemoved)} lines in PRs` : '',
                                usage.artifacts > 0 ? `${usage.artifacts} artifact${usage.artifacts === 1 ? '' : 's'}` : '',
                            ].filter(Boolean).join(' · ')}
                        </div>
                    )}
                    {usage.uncountedServers.length > 0 && (
                        <div className="text-[12px] text-[#b45309] dark:text-[#f59e0b]" data-testid="project-usage-uncounted">
                            {usage.uncountedServers.join(', ')} not counted: the server could not be reached.
                        </div>
                    )}
                    {usage.models.length > 0 && (
                        <section className="flex flex-col gap-1">
                            <h4 className="m-0 text-[13px] font-semibold">By model</h4>
                            <table className="w-full text-[12px]" data-testid="project-usage-models">
                                <tbody>
                                    {usage.models.map(m => {
                                        const u = toTokenUsage(m.usage);
                                        return (
                                            <tr key={m.model} className="border-t border-[#eee] dark:border-[#333]">
                                                <td className="py-1 pr-2">{m.model}</td>
                                                <td className="py-1 pr-2 text-right tabular-nums">{formatTokens(u.totalTokens)}</td>
                                                <td className="py-1 pr-2 text-right tabular-nums">{pct(u.totalTokens, total.totalTokens)}</td>
                                                <td className="py-1 text-right tabular-nums">{formatUsd(u.displayedUsdCost)}</td>
                                            </tr>
                                        );
                                    })}
                                </tbody>
                            </table>
                        </section>
                    )}
                    <section className="flex flex-col gap-1">
                        <h4 className="m-0 text-[13px] font-semibold">By thread</h4>
                        {threads.length === 0 ? <div className={MUTED}>No chats used tokens in this period.</div> : (
                            <table className="w-full text-[12px]" data-testid="project-usage-threads">
                                <thead>
                                    <tr className={MUTED}>
                                        <th className="py-1 pr-2 text-left font-normal">Thread</th>
                                        <th className="py-1 pr-2 text-right font-normal">Tokens</th>
                                        <th className="py-1 pr-2 text-right font-normal">Share</th>
                                        <th className="py-1 pr-2 text-right font-normal">PRs</th>
                                        <th className="py-1 pr-2 text-right font-normal">Lines</th>
                                        <th className="py-1 pr-2 text-right font-normal">Artifacts</th>
                                        <th className="py-1 text-right font-normal">Cost</th>
                                    </tr>
                                </thead>
                                <tbody>
                                    {shown.map(t => {
                                        const u = toTokenUsage(t.usage);
                                        return (
                                            <tr key={`${t.serverId}:${t.chatId}`} className="border-t border-[#eee] dark:border-[#333]" data-testid="project-usage-thread">
                                                <td className="max-w-0 py-1 pr-2">
                                                    <a href={usageThreadHash(project, t, t.linkId ? linkChat.get(t.linkId) : undefined)} onClick={onClose}
                                                        className="block truncate text-[#5b4bdb] no-underline hover:underline dark:text-[#8577f5]" title={t.title}>
                                                        {t.projectChat ? 'Project chat' : t.title}
                                                    </a>
                                                    {t.serverLabel && <span className={MUTED}> on {t.serverLabel}</span>}
                                                </td>
                                                <td className="py-1 pr-2 text-right tabular-nums">{formatTokens(u.totalTokens)}</td>
                                                <td className="py-1 pr-2 text-right tabular-nums">{pct(u.totalTokens, total.totalTokens)}</td>
                                                <td className="py-1 pr-2 text-right tabular-nums" title={t.pullRequests ? `${t.mergedPullRequests} of ${t.pullRequests} merged` : undefined}>
                                                    {t.pullRequests ? <>{t.pullRequests}{t.mergedPullRequests > 0 && <span className={MUTED}> ({t.mergedPullRequests} merged)</span>}</> : ''}
                                                </td>
                                                <td className="whitespace-nowrap py-1 pr-2 text-right tabular-nums">{t.linesAdded || t.linesRemoved ? formatLines(t.linesAdded, t.linesRemoved) : ''}</td>
                                                <td className="py-1 pr-2 text-right tabular-nums">{t.artifacts || ''}</td>
                                                <td className="py-1 text-right tabular-nums">{formatUsd(u.displayedUsdCost)}</td>
                                            </tr>
                                        );
                                    })}
                                </tbody>
                            </table>
                        )}
                        {threads.length > TOP_THREADS && (
                            <button type="button" onClick={() => setShowAll(v => !v)} data-testid="project-usage-show-all"
                                className="self-start text-[12px] text-[#5b4bdb] hover:underline dark:text-[#8577f5]">
                                {showAll ? 'Show fewer' : `Show all ${threads.length}`}
                            </button>
                        )}
                    </section>
                </>
            )}
        </div>
    );
}

function pct(part: number, whole: number): string {
    return whole > 0 ? `${Math.round((part / whole) * 100)}%` : '';
}

function Stat({ label, value, detail }: { label: string; value: string; detail?: string }) {
    return (
        <div className="rounded-lg border border-[#e5e5e5] px-3 py-2 dark:border-[#3c3c3c]">
            <div className={MUTED}>{label}</div>
            <div className="text-[16px] font-semibold tabular-nums">
                {value}{detail && <span className={cn('ml-1 text-[12px] font-normal', MUTED)}>{detail}</span>}
            </div>
        </div>
    );
}

/** "+1.2k −40" for lines added and removed. */
export function formatLines(added: number, removed: number): string {
    const n = (v: number) => (v >= 1000 ? `${(v / 1000).toFixed(v >= 10_000 ? 0 : 1)}k` : String(v));
    return `+${n(added)} \u2212${n(removed)}`;
}
