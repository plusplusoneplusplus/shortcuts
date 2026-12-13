/**
 * ScheduledView — every schedule on this machine in one list, like the Claude
 * app's Scheduled page: global chats', each local project's and each local
 * repo's, active ones first by next run. Each row can run now and pause or
 * resume. Remote projects are left out; editing stays in the classic look.
 */

import { useCallback, useEffect, useMemo, useState } from 'react';
import type { Schedule } from '@plusplusoneplusplus/coc-client';
import { getSpaCocClient, getSpaCocClientErrorMessage } from '../../api/cocClient';
import { cn } from '../../ui';
import type { ArtifactSource } from './ArtifactsView';
import { schedulesApi } from '../../api/automations';

export interface ListedSchedule { schedule: Schedule; source: ArtifactSource }

/** Every source's schedules: active first, soonest next run first, then by name. A source the server refuses is skipped. */
export async function loadAllSchedules(sources: readonly ArtifactSource[], list = (ws: string) => schedulesApi(getSpaCocClient()).list(ws)): Promise<ListedSchedule[]> {
    const lists = await Promise.all(sources.map(source => list(source.workspaceId).then(items => items.map(schedule => ({ schedule, source })), () => [] as ListedSchedule[])));
    return sortSchedules(lists.flat());
}

export function sortSchedules(items: readonly ListedSchedule[]): ListedSchedule[] {
    const next = (s: Schedule) => { const t = Date.parse(s.nextRun ?? ''); return Number.isFinite(t) ? t : Number.POSITIVE_INFINITY; };
    return [...items].sort((a, b) => {
        const activeA = a.schedule.status === 'active' ? 0 : 1;
        const activeB = b.schedule.status === 'active' ? 0 : 1;
        if (activeA !== activeB) return activeA - activeB;
        const na = next(a.schedule), nb = next(b.schedule);
        if (na !== nb) return na < nb ? -1 : 1;
        return a.schedule.name.localeCompare(b.schedule.name);
    });
}

/** "Every day at 9:00 AM", "API trigger", or "Manual only". */
export function scheduleWhen(schedule: Pick<Schedule, 'cron' | 'cronDescription' | 'api'>): string {
    if (schedule.cron) return schedule.cronDescription || schedule.cron;
    if (schedule.api) return 'API trigger';
    return 'Manual only';
}

export function timeUntil(iso: string | null | undefined, now = Date.now()): string {
    const t = Date.parse(iso ?? '');
    if (!Number.isFinite(t)) return '';
    const minutes = Math.round((t - now) / 60000);
    if (minutes <= 0) return 'due now';
    if (minutes < 60) return `in ${minutes}m`;
    const hours = Math.round(minutes / 60);
    return hours < 48 ? `in ${hours}h` : `in ${Math.round(hours / 24)}d`;
}

const STATUS_STYLE: Record<string, string> = {
    active: 'bg-[#e6f4ea] text-[#137333] dark:bg-[#1e3a26] dark:text-[#81c995]',
    paused: 'bg-[#fef7e0] text-[#b06000] dark:bg-[#3a2f12] dark:text-[#fdd663]',
};

export function ScheduledView({ sources }: { sources: ArtifactSource[] }) {
    const [items, setItems] = useState<ListedSchedule[] | null>(null);
    const [busy, setBusy] = useState<string | null>(null);
    const [error, setError] = useState<string | null>(null);
    const [notice, setNotice] = useState<string | null>(null);
    const sourceKey = sources.map(s => s.workspaceId).join('|');

    const reload = useCallback(() => loadAllSchedules(sources).then(setItems), [sourceKey]); // eslint-disable-line react-hooks/exhaustive-deps
    useEffect(() => { void reload(); }, [reload]);

    const act = useCallback(async (entry: ListedSchedule, action: 'run' | 'pause' | 'resume') => {
        const { schedule, source } = entry;
        const key = `${source.workspaceId}/${schedule.id}`;
        setBusy(key); setError(null); setNotice(null);
        try {
            const client = schedulesApi(getSpaCocClient());
            if (action === 'run') {
                await client.run(source.workspaceId, schedule.id);
                setNotice(`Started "${schedule.name}".`);
            } else {
                if (action === 'pause') {await client.disable(source.workspaceId, schedule.id);}
                else {await client.enable(source.workspaceId, schedule.id);}
            }
            await reload();
        } catch (err) {
            setError(getSpaCocClientErrorMessage(err, `Could not ${action} "${schedule.name}".`));
        } finally {
            setBusy(null);
        }
    }, [reload]);

    const counts = useMemo(() => ({ active: (items ?? []).filter(i => i.schedule.status === 'active').length, total: items?.length ?? 0 }), [items]);
    const button = 'rounded-md border border-[#d4d4d4] px-2 py-0.5 text-[12px] hover:border-[#a0a0a0] disabled:opacity-50 dark:border-[#3c3c3c]';

    return (
        <div className="h-full overflow-y-auto" data-testid="projects-scheduled-view">
            <div className="mx-auto flex max-w-[960px] flex-col gap-4 px-4 py-6 md:px-8">
                <h1 className="m-0 text-[24px] font-semibold">Scheduled</h1>
                <p className="m-0 text-[13px] text-[#616161] dark:text-[#a0a0a0]">
                    Prompts and scripts that run on a schedule or by API, from every project and repo on this machine.
                    {items && counts.total > 0 && ` ${counts.active} of ${counts.total} active.`}
                </p>
                {error && <div role="alert" className="rounded-lg border border-[#fecaca] bg-[#fef2f2] px-3 py-2 text-[12.5px] text-[#b91c1c]">{error}</div>}
                {notice && <div role="status" className="text-[12.5px] text-[#137333] dark:text-[#81c995]">{notice}</div>}
                {items === null && <div className="text-[13px] text-[#616161]">Loading…</div>}
                {items !== null && items.length === 0 && (
                    <div className="rounded-xl border border-dashed border-[#d4d4d4] px-6 py-10 text-center text-[13px] text-[#616161] dark:border-[#3c3c3c]">
                        Nothing scheduled yet. Ask a chat to run something on a schedule, or add one from a repo's Schedules tab in the classic look.
                    </div>
                )}
                {items !== null && items.length > 0 && (
                    <div className="flex flex-col divide-y divide-[#e0e0e0] rounded-xl border border-[#e0e0e0] dark:divide-[#2b2b2b] dark:border-[#3c3c3c]">
                        {items.map(entry => {
                            const { schedule, source } = entry;
                            const key = `${source.workspaceId}/${schedule.id}`;
                            const active = schedule.status === 'active';
                            return (
                                <div key={key} data-testid="projects-scheduled-row" className="flex flex-wrap items-center gap-x-3 gap-y-1 px-4 py-3">
                                    <div className="flex min-w-0 flex-1 flex-col">
                                        <span className="truncate text-[14px] font-semibold">{schedule.name}</span>
                                        <span className="truncate text-[12px] text-[#616161] dark:text-[#a0a0a0]">
                                            {scheduleWhen(schedule)} · {source.name}{schedule.targetType === 'script' ? ' · script' : ''}
                                        </span>
                                    </div>
                                    <span className="text-[12px] text-[#616161] dark:text-[#a0a0a0]">{schedule.isRunning ? 'running' : active ? timeUntil(schedule.nextRun) : ''}</span>
                                    <span className={cn('rounded-full px-2 py-0.5 text-[11px] font-medium', STATUS_STYLE[schedule.status] ?? 'bg-[#f0f0f0] text-[#616161] dark:bg-[#2a2a2a]')}>{schedule.status}</span>
                                    <button type="button" className={button} disabled={busy === key || schedule.isRunning} onClick={() => act(entry, 'run')} data-testid="projects-scheduled-run">Run now</button>
                                    <button type="button" className={button} disabled={busy === key} onClick={() => act(entry, active ? 'pause' : 'resume')} data-testid="projects-scheduled-toggle">
                                        {active ? 'Pause' : 'Resume'}
                                    </button>
                                </div>
                            );
                        })}
                    </div>
                )}
            </div>
        </div>
    );
}
