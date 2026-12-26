/**
 * ScheduledView — every schedule in one list, like the Claude app's Scheduled page: this machine's global chats',
 * each local project's and repo's, and each project's and repo's on a connected server (with the server's name),
 * active ones first by next run. Each row can run now and pause or resume. Below them, "From chats" lists what chats
 * scheduled for themselves: pending one-time wake-ups (e.g. an orchestrator asked to keep you updated) and repeating
 * loops, each with a link to its chat. Wake-ups can be cancelled; loops paused, resumed or stopped, each on its own
 * server. A server that is offline or does not answer never blanks the page: the rest shows, with one quiet line
 * naming that server.
 */

import { useProjectListStatus } from './ProjectListStatus';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { CronEntry, Schedule, ScheduleRunRecord } from '@plusplusoneplusplus/coc-shared/coc';
import { getCocClientFor, getSpaCocClientErrorMessage } from '../../api/cocClient';
import { cn } from '../../ui';
import { formatRelativeTime } from '../../utils/format';
import { ServerName, UnreadableServers, readEverySource, splitServerNames, type ArtifactSource, type SourceReads } from './ArtifactsView';
import { schedulesApi } from '../../api/automations';
import { cronsApi, wakeupsApi, type ChatWakeup } from '../../api/chatAutomations';
import { formatCronInterval } from '../repo-detail/unified-right-panel/chatAutomationModel';
import { chatHash, SCHEDULED_HASH, scheduleHash, type ProjectKind } from './projectsModel';
import { ScheduleForm } from '../schedules/ScheduleForm';
import { ScheduleDetail } from '../schedules/ScheduleDetail';
import { describeRunTiming, describeScheduleNextRun, describeScheduleTimer } from '../schedules/scheduleTypes';
import { timeUntil } from '../schedules/scheduleClock';
import { startLiveRead } from '../../api/liveRead';
import { locale, tr, type MessageKey } from '../../../i18n';

export interface ListedSchedule { schedule: Schedule; source: ArtifactSource }

/** Every source's schedules: active first, soonest next run first, then by name. */
export async function loadAllSchedules(
    sources: readonly ArtifactSource[],
    list = (source: ArtifactSource) => schedulesApi(getCocClientFor(source.baseUrl)).list(source.workspaceId),
    onProgress?: (reads: SourceReads<ListedSchedule>) => void,
    timeoutMs?: number,
): Promise<SourceReads<ListedSchedule>> {
    const read = (source: ArtifactSource) => list(source).then(items => items.map(schedule => ({ schedule, source })));
    const sorted = (reads: SourceReads<ListedSchedule>) => ({ ...reads, items: sortSchedules(reads.items) });
    return sorted(await readEverySource(sources, read, onProgress && (reads => onProgress(sorted(reads))), timeoutMs));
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

/** Something a chat scheduled for itself: a one-time wake-up or a repeating loop. */
export type ChatFollowUp =
    | { kind: 'wakeup'; wakeup: ChatWakeup; source: ArtifactSource }
    | { kind: 'loop'; cron: CronEntry; source: ArtifactSource };

export interface ChatFollowUpReaders {
    wakeups(source: ArtifactSource): Promise<ChatWakeup[]>;
    loops(source: ArtifactSource): Promise<CronEntry[]>;
}

const defaultReaders: ChatFollowUpReaders = {
    wakeups: source => wakeupsApi(getCocClientFor(source.baseUrl)).list(source.workspaceId),
    loops: source => cronsApi(getCocClientFor(source.baseUrl)).list(source.workspaceId),
};

/** When a follow-up next runs, or null for a paused loop. */
function followUpNext(item: ChatFollowUp): string | null {
    return item.kind === 'wakeup' ? item.wakeup.firesAt : item.cron.status === 'active' ? item.cron.nextTickAt : null;
}

/** Every source's pending wake-ups and live (active or paused) loops: live ones first, soonest next run first. */
export async function loadChatFollowUps(
    sources: readonly ArtifactSource[],
    readers: ChatFollowUpReaders = defaultReaders,
    onProgress?: (reads: SourceReads<ChatFollowUp>) => void,
    timeoutMs?: number,
): Promise<SourceReads<ChatFollowUp>> {
    const read = async (source: ArtifactSource): Promise<ChatFollowUp[]> => {
        const [wakeups, loops] = await Promise.allSettled([Promise.resolve().then(() => readers.wakeups(source)), Promise.resolve().then(() => readers.loops(source))]);
        if (wakeups.status === 'rejected' && loops.status === 'rejected') throw wakeups.reason;
        return [
            ...(wakeups.status === 'fulfilled' ? wakeups.value : []).map((wakeup): ChatFollowUp => ({ kind: 'wakeup', wakeup, source })),
            ...(loops.status === 'fulfilled' ? loops.value : []).filter(c => c.status === 'active' || c.status === 'paused').map((cron): ChatFollowUp => ({ kind: 'loop', cron, source })),
        ];
    };
    const next = (item: ChatFollowUp) => { const t = Date.parse(followUpNext(item) ?? ''); return Number.isFinite(t) ? t : Number.POSITIVE_INFINITY; };
    const sorted = (reads: SourceReads<ChatFollowUp>) => ({ ...reads, items: [...reads.items].sort((a, b) => next(a) - next(b)) });
    return sorted(await readEverySource(sources, read, onProgress && (reads => onProgress(sorted(reads))), timeoutMs));
}

/** "Once at 4:30 AM" (with the day when it isn't today) for a wake-up. */
export function wakeupWhen(firesAt: string | null, now = new Date()): string {
    const at = new Date(firesAt ?? '');
    if (!Number.isFinite(at.getTime())) return tr('projects.once');
    const time = at.toLocaleTimeString(locale, { hour: 'numeric', minute: '2-digit' });
    const sameDay = at.toDateString() === now.toDateString();
    return sameDay ? tr('projects.onceAtTime', { time }) : tr('projects.onceDateAtTime', { date: at.toLocaleDateString(locale, { month: 'short', day: 'numeric' }), time });
}

/** "Every day at 9:00 AM", "API trigger", or "Manual only". */
export function scheduleWhen(schedule: Pick<Schedule, 'cron' | 'cronDescription' | 'api'> & Partial<Pick<Schedule, 'cronTimeZone' | 'nextRun' | 'cronError' | 'cronStillRuns'>>): string {
    if (schedule.cron) return describeScheduleTimer(schedule) || schedule.cron;
    if (schedule.api) return tr('projects.apiTrigger');
    return tr('projects.manualOnly');
}

const REFRESH_MS = 30_000;
const COULD_NOT = {
    run: 'projects.couldNotRunName',
    pause: 'projects.couldNotPauseName',
    resume: 'projects.couldNotResumeName',
    cancel: 'projects.couldNotCancelName',
    stop: 'projects.couldNotStopName',
} as const;

/** A local project or repo a new schedule can be added to. */
export interface ScheduleTarget { workspaceId: string; name: string; kind: ProjectKind }

const fieldClass = 'rounded-md border border-[#d4d4d4] bg-white px-2 py-1 text-[13px] dark:border-line-dark dark:bg-page-dark';

/**
 * Pick a project or repo, then fill in the same forms a repo's Schedules tab uses (prompt first, "Advanced" for
 * scripts).
 */
export function NewSchedulePanel({ targets, onCreated, onCancel }: {
    targets: readonly ScheduleTarget[];
    onCreated: (target: ScheduleTarget) => void;
    onCancel: () => void;
}) {
    const [workspaceId, setWorkspaceId] = useState(targets.length === 1 ? targets[0].workspaceId : '');
    const target = targets.find(t => t.workspaceId === workspaceId) ?? null;
    const projects = targets.filter(t => t.kind === 'group');
    const repos = targets.filter(t => t.kind === 'repo');
    const option = (t: ScheduleTarget) => <option key={t.workspaceId} value={t.workspaceId}>{t.name}</option>;
    const created = () => { if (target) {onCreated(target);} };

    return (
        <section className="flex flex-col gap-3 rounded-xl border border-line px-4 py-4 dark:border-line-dark" data-testid="projects-scheduled-new">
            <h2 className="m-0 text-[15px] font-semibold">{tr('projects.newSchedule')}</h2>
            <label className="flex flex-wrap items-center gap-2 text-[13px]">
                <span>{tr('projects.addTo')}</span>
                <select className={fieldClass} value={workspaceId} data-testid="projects-scheduled-new-target"
                    onChange={e => setWorkspaceId(e.target.value)}>
                    <option value="" disabled>{tr('projects.chooseAProjectOrRepo')}</option>
                    {projects.length > 0 && <optgroup label={tr('projects.projects')}>{projects.map(option)}</optgroup>}
                    {repos.length > 0 && <optgroup label={tr('projects.repos')}>{repos.map(option)}</optgroup>}
                </select>
            </label>
            {!target && (
                <div className="flex justify-end">
                    <button type="button" className="rounded-md border border-[#d4d4d4] px-2 py-0.5 text-[12px] hover:border-[#a0a0a0] dark:border-line-dark" onClick={onCancel} data-testid="projects-scheduled-new-cancel">{tr('common.cancel')}</button>
                </div>
            )}
            {/* Keyed by workspace: the form's defaults (like the output folder) come from it. */}
            {target && (
                <ScheduleForm key={target.workspaceId} workspaceId={target.workspaceId} onCreated={created} onCancel={onCancel} />
            )}
        </section>
    );
}

const STATUS_TEXT: Record<string, string> = {
    active: tr('projects.scheduleActive'), paused: tr('projects.schedulePaused'), stopped: tr('projects.scheduleStopped'), failed: tr('projects.scheduleFailed'),
};
const LAST_RUN_TEXT: Record<string, MessageKey> = {
    failed: 'projects.runFailedTime', cancelled: 'projects.runCancelledTime', missed: 'projects.runMissedTime', running: 'projects.runRunningTime',
};
const capitalizeFirst = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);
const STATUS_STYLE: Record<string, string> = {
    active: 'bg-[#e6f4ea] text-[#137333] dark:bg-[#1e3a26] dark:text-[#81c995]',
    paused: 'bg-[#fef7e0] text-[#b06000] dark:bg-[#3a2f12] dark:text-[#fdd663]',
};

export function ScheduledView({ sources, unreachable = [], unreadable = [], targets = [], open }: {
    sources: ArtifactSource[];
    /** Connected servers known to be offline before any read. */
    unreachable?: readonly string[];
    /** Online connected servers whose project list failed to load. */
    unreadable?: readonly string[];
    targets?: readonly ScheduleTarget[];
    open?: { selectionId: string; scheduleId: string };
}) {
    const [creating, setCreating] = useState(false);
    const list = useProjectListStatus();
    const noTargetsReason = targets.length > 0 ? undefined
        : list.state === 'loading' ? tr('projects.projectsAreStillLoading')
            : list.state === 'error' ? tr('projects.projectsDidNotLoadTryAgain')
                : tr('projects.addAProjectOrRepoFirst');
    const [scheduleReads, setScheduleReads] = useState<SourceReads<ListedSchedule> | null>(null);
    const [busy, setBusy] = useState<string | null>(null);
    const [error, setError] = useState<string | null>(null);
    const [notice, setNotice] = useState<string | null>(null);
    const [editingId, setEditingId] = useState<string | null>(null);
    const [editDirty, setEditDirty] = useState(false);
    const [retainDeletedDraft, setRetainDeletedDraft] = useState(false);
    const [history, setHistory] = useState<ScheduleRunRecord[]>([]);
    const [historyError, setHistoryError] = useState<string | null>(null);
    const [lastKnownOpenEntry, setLastKnownOpenEntry] = useState<ListedSchedule | null>(null);
    const [confirmedDeletedKey, setConfirmedDeletedKey] = useState<string | null>(null);
    const sourceKey = sources.map(s => `${s.selectionId}@${s.baseUrl ?? ''}`).join('|');

    const [followUpReads, setFollowUpReads] = useState<SourceReads<ChatFollowUp> | null>(null);
    const loaded = useRef(false);
    useEffect(() => { loaded.current = false; }, [sourceKey]);

    // The first load shows each source as it answers; refreshes keep the
    // current lists until every source has answered, so rows never blink out.
    const reload = useCallback(() => {
        const first = !loaded.current;
        return Promise.all([
            loadAllSchedules(sources, undefined, first ? setScheduleReads : undefined).then(setScheduleReads),
            loadChatFollowUps(sources, undefined, first ? setFollowUpReads : undefined).then(setFollowUpReads),
        ]).then(() => { loaded.current = true; });
    }, [sourceKey]); // eslint-disable-line react-hooks/exhaustive-deps
    const items = scheduleReads && !(scheduleReads.pending > 0 && scheduleReads.items.length === 0) ? scheduleReads.items : null;
    const followUps = followUpReads && !(followUpReads.pending > 0 && followUpReads.items.length === 0) ? followUpReads.items : null;
    const listedOpenEntry = open && items?.find(entry =>
        entry.source.selectionId === open.selectionId && entry.schedule.id === open.scheduleId,
    );
    const knownOpenEntry = open
        && lastKnownOpenEntry?.source.selectionId === open.selectionId
        && lastKnownOpenEntry.schedule.id === open.scheduleId
        ? lastKnownOpenEntry
        : null;
    const openKey = open ? JSON.stringify([open.selectionId, open.scheduleId]) : null;
    const ownerRead = !!open && !!scheduleReads?.readSources.includes(open.selectionId);
    const scheduleDeleted = ownerRead ? !listedOpenEntry : !!openKey && confirmedDeletedKey === openKey;
    const keepDeletedDraft = scheduleDeleted && editingId === open?.scheduleId && (editDirty || retainDeletedDraft);
    const openEntry = listedOpenEntry ?? (!scheduleDeleted || keepDeletedDraft ? knownOpenEntry : null);
    const names = useMemo(() => splitServerNames(
        [...unreachable, ...(scheduleReads?.offlineServers ?? []), ...(followUpReads?.offlineServers ?? [])],
        [...unreadable, ...(scheduleReads?.failedServers ?? []), ...(followUpReads?.failedServers ?? [])],
    ), [unreachable, unreadable, scheduleReads?.offlineServers, scheduleReads?.failedServers, followUpReads?.offlineServers, followUpReads?.failedServers]);
    useEffect(() => {
        // Wake-ups fire and loops tick on their own: refresh while the page is visible.
        return startLiveRead({ read: reload, everyMs: REFRESH_MS }).stop;
    }, [reload]);

    useEffect(() => {
        setEditingId(null);
        setEditDirty(false);
        setRetainDeletedDraft(false);
    }, [open?.selectionId, open?.scheduleId]);

    useEffect(() => {
        if (scheduleDeleted && editingId === open?.scheduleId && editDirty) setRetainDeletedDraft(true);
    }, [scheduleDeleted, editingId, editDirty, open?.scheduleId]);

    useEffect(() => {
        setLastKnownOpenEntry(null);
        setHistory([]);
        setHistoryError(null);
    }, [openKey]);

    useEffect(() => {
        if (listedOpenEntry) setLastKnownOpenEntry(listedOpenEntry);
    }, [listedOpenEntry]);

    useEffect(() => {
        if (ownerRead) setConfirmedDeletedKey(listedOpenEntry ? null : openKey);
    }, [ownerRead, listedOpenEntry, openKey]);

    useEffect(() => {
        if (!open || !openEntry) return;
        let cancelled = false;
        setHistoryError(null);
        schedulesApi(getCocClientFor(openEntry.source.baseUrl)).history(openEntry.source.workspaceId, openEntry.schedule.id)
            .then(runs => { if (!cancelled) setHistory(runs); })
            .catch(error => {
                if (!cancelled) setHistoryError(getSpaCocClientErrorMessage(error, tr('projects.couldNotLoadRunHistory')));
            });
        return () => { cancelled = true; };
    }, [
        openKey,
        openEntry?.source.workspaceId,
        openEntry?.source.baseUrl,
        openEntry?.schedule.lastRun?.id,
        openEntry?.schedule.isRunning,
    ]);

    const actOnFollowUp = useCallback(async (item: ChatFollowUp, action: 'cancel' | 'pause' | 'resume') => {
        const ws = item.source.workspaceId;
        const key = item.kind === 'wakeup' ? `wakeup:${item.source.selectionId}/${item.wakeup.id}` : `loop:${item.source.selectionId}/${item.cron.id}`;
        const label = item.kind === 'wakeup' ? item.wakeup.name : item.cron.description;
        const client = getCocClientFor(item.source.baseUrl);
        setBusy(key); setError(null); setNotice(null);
        try {
            if (item.kind === 'wakeup') {
                await wakeupsApi(client).cancel(ws, item.wakeup.id);
                setNotice(tr('projects.cancelledLabel', { label }));
            } else {
                const crons = cronsApi(client);
                if (action === 'pause') {await crons.pause(ws, item.cron.id);}
                else if (action === 'resume') {await crons.resume(ws, item.cron.id);}
                else {await crons.delete(ws, item.cron.id); setNotice(tr('projects.stoppedLabel', { label }));}
            }
            await reload();
        } catch (err) {
            const verb = action === 'cancel' && item.kind !== 'wakeup' ? 'stop' : action;
            setError(getSpaCocClientErrorMessage(err, tr(COULD_NOT[verb], { name: label })));
        } finally {
            setBusy(null);
        }
    }, [reload]);

    const act = useCallback(async (entry: ListedSchedule, action: 'run' | 'pause' | 'resume') => {
        const { schedule, source } = entry;
        const key = `${source.selectionId}/${schedule.id}`;
        setBusy(key); setError(null); setNotice(null);
        try {
            const client = schedulesApi(getCocClientFor(source.baseUrl));
            if (action === 'run') {
                await client.run(source.workspaceId, schedule.id);
                setNotice(tr('projects.startedName', { name: schedule.name }));
            } else {
                if (action === 'pause') {await client.disable(source.workspaceId, schedule.id);}
                else {await client.enable(source.workspaceId, schedule.id);}
            }
            await reload();
        } catch (err) {
            setError(getSpaCocClientErrorMessage(err, tr(COULD_NOT[action], { name: schedule.name })));
        } finally {
            setBusy(null);
        }
    }, [reload]);

    const deleteSchedule = useCallback(async (entry: ListedSchedule) => {
        const { schedule, source } = entry;
        const slug = schedule.id.replace(/^repo:/, '');
        const message = schedule.source === 'repo'
            ? tr('projects.thisWillPermanentlyDeleteGithubSchedules', { slug })
            : tr('projects.deleteThisSchedule');
        if (!confirm(message)) return;
        setBusy(`${source.selectionId}/${schedule.id}`);
        setError(null);
        try {
            await schedulesApi(getCocClientFor(source.baseUrl)).delete(source.workspaceId, schedule.id);
            setEditingId(null);
            setNotice(tr('projects.deletedName', { name: schedule.name }));
            location.hash = SCHEDULED_HASH;
            await reload();
        } catch (err) {
            setError(getSpaCocClientErrorMessage(err, tr('projects.couldNotDeleteName', { name: schedule.name })));
        } finally {
            setBusy(null);
        }
    }, [reload]);

    const runOpenSchedule = useCallback(async (scheduleId: string) => {
        if (!openEntry || openEntry.schedule.id !== scheduleId) return;
        await act(openEntry, 'run');
        try {
            const runs = await schedulesApi(getCocClientFor(openEntry.source.baseUrl)).history(openEntry.source.workspaceId, scheduleId);
            setHistory(runs);
            setHistoryError(null);
        } catch (err) {
            setHistoryError(getSpaCocClientErrorMessage(err, tr('projects.couldNotLoadRunHistory')));
        }
    }, [act, openEntry]);

    const onCreated = useCallback((target: ScheduleTarget) => {
        setCreating(false); setError(null);
        setNotice(tr('projects.addedAScheduleToName', { name: target.name }));
        void reload();
    }, [reload]);

    const counts = useMemo(() => ({ active: (items ?? []).filter(i => i.schedule.status === 'active').length, total: items?.length ?? 0 }), [items]);
    const button = 'rounded-md border border-[#d4d4d4] px-2 py-0.5 text-[12px] hover:border-[#a0a0a0] disabled:opacity-50 dark:border-line-dark';

    return (
        <div className="h-full overflow-y-auto" data-testid="projects-scheduled-view">
            <div className="mx-auto flex max-w-[960px] flex-col gap-4 px-4 py-6 md:px-8">
                <div className="flex items-center justify-between gap-3 min-h-[36px]">
                    <h1 className="m-0 max-md:sr-only text-[24px] font-semibold">{tr('projects.scheduled')}</h1>
                    {!open && !creating && (
                        <button type="button" disabled={targets.length === 0} title={noTargetsReason}
                            onClick={() => { setCreating(true); setNotice(null); }}
                            className="rounded-lg bg-accent px-3 py-1.5 text-[13px] font-semibold text-white hover:bg-[#4a3bc4] disabled:opacity-50" data-testid="projects-scheduled-new-button">
                            {tr('projects.newSchedule')}
                        </button>
                    )}
                </div>
                {!open && <p className="m-0 text-[13px] text-ink-soft dark:text-ink-dark-soft">
                    {tr('projects.promptsAndScriptsThatRunOn')}
                    {items && counts.total > 0 && ` ${tr('projects.activeOfTotalActive', { active: counts.active, total: counts.total })}`}
                </p>}
                {error && <div role="alert" className="rounded-lg border border-[#fecaca] bg-[#fef2f2] px-3 py-2 text-[12.5px] text-[#b91c1c]">{error}</div>}
                {notice && <div role="status" className="text-[12.5px] text-[#137333] dark:text-[#81c995]">{notice}</div>}
                <UnreadableServers servers={names.failed} offline={names.offline} />
                {!open && creating && <NewSchedulePanel targets={targets} onCreated={onCreated} onCancel={() => setCreating(false)} />}
                {open ? (
                    <section className="flex flex-col gap-3" data-testid="projects-scheduled-detail">
                        <div className="flex flex-wrap items-center gap-2 text-[13px]">
                            <a href={SCHEDULED_HASH} className="text-accent dark:text-[#4fc3f7] hover:underline" data-testid="projects-scheduled-back">
                                {tr('projects.backToSchedules')}
                            </a>
                            {openEntry && <ServerName source={openEntry.source} testId="projects-scheduled-detail-server" />}
                        </div>
                        {historyError && <div role="alert" className="text-[12px] text-[#b91c1c]">{historyError}</div>}
                        {keepDeletedDraft && <div role="alert" className="text-[12px] text-[#b91c1c]">{tr('projects.thisScheduleWasDeletedYourUnsaved')}</div>}
                        {openEntry ? (
                            <ScheduleDetail
                                schedule={openEntry.schedule}
                                workspaceId={openEntry.source.workspaceId}
                                baseUrl={openEntry.source.baseUrl}
                                selectionId={openEntry.source.selectionId}
                                history={history}
                                editingId={editingId}
                                showDuplicate={false}
                                onRunNow={runOpenSchedule}
                                onPauseResume={schedule => {
                                    void act(openEntry, schedule.status === 'active' ? 'pause' : 'resume');
                                }}
                                onEdit={setEditingId}
                                onEditDirtyChange={setEditDirty}
                                onDuplicate={() => undefined}
                                onDelete={() => { void deleteSchedule(openEntry); }}
                                onCancelEdit={() => { setEditingId(null); setRetainDeletedDraft(false); }}
                                onSaved={() => { setEditingId(null); setRetainDeletedDraft(false); void reload(); }}
                            />
                        ) : items === null ? (
                            <div className="text-[13px] text-ink-soft dark:text-ink-dark-soft">{tr('projects.loadingSchedule')}</div>
                        ) : (
                            <div className="rounded-lg border border-line px-4 py-3 text-[13px] text-ink-soft dark:border-line-dark dark:text-ink-dark-soft" data-testid="projects-scheduled-detail-unavailable">
                                {tr('projects.scheduleDetailsAreUnavailableItMay')}
                            </div>
                        )}
                    </section>
                ) : (
                    <>
                {items === null && <div className="text-[13px] text-ink-soft dark:text-ink-dark-soft">{tr('common.loading')}</div>}
                {items !== null && items.length === 0 && followUps !== null && followUps.length > 0 && (
                    <div className="text-[13px] text-ink-soft dark:text-ink-dark-soft">{tr('projects.noSchedulesYet')}</div>
                )}
                {items !== null && items.length === 0 && followUps !== null && followUps.length === 0 && (
                    <div className="rounded-xl border border-dashed border-[#d4d4d4] px-6 py-10 text-center text-[13px] text-ink-soft dark:text-ink-dark-soft dark:border-line-dark">
                        {tr('projects.nothingScheduledYetClickNewSchedule')}
                    </div>
                )}
                {items !== null && items.length > 0 && (
                    <div className="flex flex-col divide-y divide-line rounded-xl border border-line dark:divide-[#2b2b2b] dark:border-line-dark">
                        {items.map(entry => {
                            const { schedule, source } = entry;
                            const key = `${source.selectionId}/${schedule.id}`;
                            const active = schedule.status === 'active';
                            const lastRun = schedule.isRunning ? undefined : schedule.lastRun;
                            // "Missed at 1:00 AM: CoC was not running" says it all; a late run says so after "ran …".
                            const missed = lastRun?.status === 'missed';
                            const timing = lastRun ? describeRunTiming(lastRun) : null;
                            return (
                                <div key={key} data-testid="projects-scheduled-row" className="flex flex-wrap items-center gap-x-3 gap-y-1 px-4 py-3">
                                    <div className="flex min-w-0 flex-1 flex-col max-sm:basis-full">
                                        <a
                                            href={scheduleHash(source.selectionId, schedule.id)}
                                            className="truncate text-[14px] font-semibold text-accent hover:underline dark:text-[#4fc3f7]"
                                            data-testid="projects-scheduled-open-detail"
                                        >
                                            {schedule.name}
                                        </a>
                                        <span className="flex min-w-0 items-center gap-1.5 text-[12px] text-ink-soft dark:text-ink-dark-soft">
                                            <span className="truncate" title={describeScheduleNextRun(schedule)}>{scheduleWhen(schedule)} · {source.name}{schedule.targetType === 'script' ? ` ${tr('projects.script')}` : ''}</span>
                                            <ServerName source={source} testId="projects-scheduled-server" />
                                        </span>
                                    </div>
                                    <span className="min-w-0 max-sm:basis-full text-[12px] leading-4 text-ink-soft dark:text-ink-dark-soft" title={describeScheduleNextRun(schedule)} data-testid="projects-scheduled-run-summary">
                                        {[
                                            active ? timeUntil(schedule.nextRun) : '',
                                            schedule.isRunning
                                                ? tr('projects.scheduleRunning')
                                                : missed
                                                ? timing
                                                : lastRun
                                                ? tr(LAST_RUN_TEXT[lastRun.status] ?? 'projects.runRanTime', { time: formatRelativeTime(lastRun.startedAt) })
                                                : '',
                                            missed ? '' : timing,
                                            missed ? '' : lastRun?.error,
                                        ].filter(Boolean).join(' · ')}
                                    </span>
                                    <span className={cn('rounded-full px-2 py-0.5 text-[11px] font-medium', STATUS_STYLE[schedule.status] ?? 'bg-hover-soft text-ink-soft dark:text-ink-dark-soft dark:bg-hover-dark-soft')}>{STATUS_TEXT[schedule.status] ?? schedule.status}</span>
                                    <button type="button" className={button} disabled={busy === key || schedule.isRunning} onClick={() => act(entry, 'run')} data-testid="projects-scheduled-run">{tr('projects.runNow')}</button>
                                    <button type="button" className={button} disabled={busy === key} onClick={() => act(entry, active ? 'pause' : 'resume')} data-testid="projects-scheduled-toggle">
                                        {active ? tr('projects.pause') : tr('projects.resume')}
                                    </button>
                                </div>
                            );
                        })}
                    </div>
                )}
                {followUps !== null && followUps.length > 0 && (
                    <section className="flex flex-col gap-2" data-testid="projects-scheduled-chats">
                        <h2 className="m-0 text-[15px] font-semibold">{tr('projects.fromChats')}</h2>
                        <p className="m-0 text-[12.5px] text-ink-soft dark:text-ink-dark-soft">{tr('projects.wakeUpsAndLoopsThatChats')}</p>
                        <div className="flex flex-col divide-y divide-line rounded-xl border border-line dark:divide-[#2b2b2b] dark:border-line-dark">
                            {followUps.map(item => {
                                const ws = item.source.selectionId;
                                const isWakeup = item.kind === 'wakeup';
                                const key = isWakeup ? `wakeup:${ws}/${item.wakeup.id}` : `loop:${ws}/${item.cron.id}`;
                                const name = isWakeup ? item.wakeup.name : item.cron.description;
                                const processId = isWakeup ? item.wakeup.processId : item.cron.processId;
                                const when = isWakeup ? wakeupWhen(item.wakeup.firesAt) : capitalizeFirst(formatCronInterval(item.cron.intervalMs));
                                const paused = !isWakeup && item.cron.status === 'paused';
                                return (
                                    <div key={key} data-testid="projects-scheduled-chat-row" className="flex flex-wrap items-center gap-x-3 gap-y-1 px-4 py-3">
                                        <div className="flex min-w-0 flex-1 flex-col max-sm:basis-full">
                                            <span className="truncate text-[14px] font-semibold" title={isWakeup ? item.wakeup.prompt : item.cron.prompt}>{name}</span>
                                            <span className="flex min-w-0 items-center gap-1.5 text-[12px] text-ink-soft dark:text-ink-dark-soft">
                                                <span className="truncate">{when} · {item.source.name} · <a href={chatHash(item.source.selectionId, processId)} className="underline-offset-2 hover:underline" data-testid="projects-scheduled-open-chat">{tr('projects.openChat')}</a></span>
                                                <ServerName source={item.source} testId="projects-scheduled-server" />
                                            </span>
                                        </div>
                                        <span className="text-[12px] text-ink-soft dark:text-ink-dark-soft">{paused ? '' : timeUntil(followUpNext(item))}</span>
                                        <span className={cn('rounded-full px-2 py-0.5 text-[11px] font-medium', paused ? STATUS_STYLE.paused : STATUS_STYLE.active)}>
                                            {isWakeup ? 'wake-up' : paused ? tr('projects.paused') : tr('projects.loop')}
                                        </span>
                                        {!isWakeup && (
                                            <button type="button" className={button} disabled={busy === key} onClick={() => actOnFollowUp(item, paused ? 'resume' : 'pause')} data-testid="projects-scheduled-chat-toggle">
                                                {paused ? tr('projects.resume') : tr('projects.pause')}
                                            </button>
                                        )}
                                        <button type="button" className={button} disabled={busy === key} onClick={() => actOnFollowUp(item, 'cancel')} data-testid="projects-scheduled-chat-cancel">
                                            {isWakeup ? tr('common.cancel') : tr('projects.stop')}
                                        </button>
                                    </div>
                                );
                            })}
                        </div>
                    </section>
                )}
                    </>
                )}
            </div>
        </div>
    );
}
