/**
 * ThreadList — the Threads tab's list in the Projects look, like the Claude app's: a search box with view options
 * (group by status, date or nothing; sort by last update or creation), groups of thread rows, a ⋯ menu on each row
 * (open in a new window, rename, mark read or unread, pin, resolve, archive), a state dot and a blue dot on threads
 * with an unread result.
 */

import { ArtifactThumbnail } from './ArtifactThumbnail';
import { RunLocationIcon, type RunLocation } from './RunLocationIcon';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { cn } from '../../ui';
import { ListStallHint } from '../chat/StreamStallNote';
import { ThreadStageDot } from './ThreadStateDot';
import { isStalledByOfflineHost, useThreadHostStates, type ThreadHost, type ThreadHostState } from './threadConnection';
import { RowMenuButton, type RowMenuItem } from './RowMenu';
import { HoverCard } from '../../shared/link-chips/PrHoverCard';
import { ThreadPrList, threadPrSource, type ThreadPrData } from './ThreadPrChip';
import { useThreadRowMotion } from './threadRowMotion';
import { hasPullRequestsToReview, itemStage, timeAgo, type ShellChat, type ThreadResolution } from './projectsModel';
import type { SandboxPullRequestState } from '@plusplusoneplusplus/coc-shared/coc';
import { useReposOptional } from '../../contexts/ReposContext';
import { loadLinkChip, readLinkChip, useLinkChipsVersion } from '../../shared/link-chips/linkChipData';
import { useDismiss } from '../../hooks/ui/useDismiss';
import { locale, tr } from '../../../i18n';

export interface ThreadItem {
    id: string;
    title: string;
    /** Second line: the latest reply (the live status line), else the opening prompt or which chat started this thread. */
    subtitle: string;
    state: ShellChat['state'];
    /** Running thread: last stream output, for the "No output for N min" hint. */
    lastOutputAt?: string;
    activityAt?: string;
    /** When the thread started (Sort by: Date created). */
    startedAt?: string;
    /** Set for a thread running in a project sandbox: its link id. */
    linkId?: string;
    /** For another chat in that sandbox (one the linked chat started): its process id. */
    processId?: string;
    /** Set while GitHub refused the thread's push: where to fix it (Settings > Accounts of the server that runs it). */
    fixLink?: { label: string; href: string };
    /** Pull requests the thread opened (sandbox threads). */
    pullRequests?: Array<{ name: string; url: string; state?: SandboxPullRequestState }>;
    /** Pull requests bound to a local chat, by repo workspace and number (shown only; they don't move the row's group). */
    boundPrs?: Array<{ workspaceId: string; number: string }>;
    /** Artifacts the thread saved, newest first: a count chip on the row that lists them. */
    artifacts?: ThreadArtifact[];
    /** The thread's last Resolve / Reopen. */
    resolution?: ThreadResolution;
    /** Shown under Resolved (see {@link isThreadResolved}). */
    resolved?: boolean;
    /** Set aside until this time: the row sits under "Reminder set" (see {@link activeReminder}). */
    remindAt?: string;
    /** A finished local chat whose last result has not been read; undefined when read state does not apply. */
    unread?: boolean;
    /** Where the thread runs: an icon beside the time, the machine in its tip. */
    location?: RunLocation;
    /** The remote server the thread runs on (absent on this computer): its live state sets {@link hostState}. */
    host?: ThreadHost;
    /** Set while that server is offline or (re)connecting: the row's dot goes red or yellow. */
    hostState?: ThreadHostState;
    /** When the user pinned the thread (ISO time); absent = not pinned. Pinned threads list first. */
    pinnedAt?: string;
}

// ── View options ─────────────────────────────────────────────────────────────

export type ThreadGroupBy = 'status' | 'date' | 'none';
export type ThreadSortBy = 'updated' | 'created';
export interface ThreadViewOptions { groupBy: ThreadGroupBy; sortBy: ThreadSortBy }

export const DEFAULT_THREAD_VIEW: ThreadViewOptions = { groupBy: 'status', sortBy: 'updated' };
export const THREAD_VIEW_KEY = 'coc-projects-thread-view';

export function readThreadView(storage: Pick<Storage, 'getItem'> | undefined = safeStorage()): ThreadViewOptions {
    try {
        const parsed = JSON.parse(storage?.getItem(THREAD_VIEW_KEY) ?? '{}') as Partial<ThreadViewOptions>;
        return {
            groupBy: parsed.groupBy === 'date' || parsed.groupBy === 'none' ? parsed.groupBy : 'status',
            sortBy: parsed.sortBy === 'created' ? 'created' : 'updated',
        };
    } catch {
        return DEFAULT_THREAD_VIEW;
    }
}

export function writeThreadView(view: ThreadViewOptions, storage: Pick<Storage, 'setItem'> | undefined = safeStorage()): void {
    try { storage?.setItem(THREAD_VIEW_KEY, JSON.stringify(view)); } catch { /* private mode */ }
}

function safeStorage(): Storage | undefined {
    try { return typeof window === 'undefined' ? undefined : window.localStorage; } catch { return undefined; }
}

// ── Grouping ─────────────────────────────────────────────────────────────────

/**
 * Each row PR's state as this dashboard last read it from GitHub / Azure DevOps (the link-chip cache, through a
 * registered workspace for the PR's repo), wins over the sandbox host's stored state, so a PR merged by hand shows as
 * merged, and the thread leaves Ready for review, even when the host has not re-read it yet or runs an older CoC. PRs
 * already merged or closed are not re-read.
 */
export function withLivePullRequestStates(
    items: ThreadItem[],
    liveState: (url: string) => SandboxPullRequestState | undefined,
): ThreadItem[] {
    let changed = false;
    const next = items.map(item => {
        if (!item.pullRequests?.length) return item;
        let rowChanged = false;
        const prs = item.pullRequests.map(pr => {
            const state = liveState(pr.url);
            if (!state || state === pr.state) return pr;
            rowChanged = true;
            return { ...pr, state };
        });
        if (!rowChanged) return item;
        changed = true;
        return { ...item, pullRequests: prs };
    });
    return changed ? next : items;
}

function useLivePullRequestStates(items: ThreadItem[]): ThreadItem[] {
    const repos = useReposOptional()?.repos ?? [];
    useLinkChipsVersion();
    const targets = new Map<string, ReturnType<typeof threadPrSource>>();
    for (const item of items) {
        for (const pr of item.pullRequests ?? []) {
            if (pr.state === 'merged' || pr.state === 'closed') continue;
            const source = threadPrSource({ url: pr.url, name: pr.name }, repos);
            if (source.key) targets.set(pr.url, source);
        }
    }
    const keys = [...targets.values()].map(t => t.key).sort().join('\n');
    useEffect(() => {
        for (const t of targets.values()) loadLinkChip(t.key!, t.load);
        // `targets` is derived from `keys`; reloading on its identity would refetch every render.
    }, [keys]);
    return withLivePullRequestStates(items, url => {
        const key = targets.get(url)?.key;
        const entry = key ? readLinkChip<ThreadPrData>(key) : null;
        return entry?.status === 'ready' ? entry.value.state : undefined;
    });
}

/** The group a set-aside thread sits in until its reminder is due. */
export const REMINDER_GROUP = tr('projects.reminderSet');

/** The group pinned threads sit in, above every other group. */
export const PINNED_GROUP = tr('projects.pinned2');

/** The overview's stages, top to bottom. Reminder set and Resolved start collapsed. */
export const THREAD_GROUPS: Array<{ label: string; collapsed?: boolean; matches: (item: ThreadItem) => boolean }> = [
    { label: tr('projects.readyForReview'), matches: i => !i.resolved && i.state === 'done' && hasPullRequestsToReview(i.pullRequests) },
    { label: tr('projects.failed'), matches: i => !i.resolved && i.state === 'failed' },
    { label: tr('projects.waiting'), matches: i => !i.resolved && i.state === 'limited' },
    { label: tr('projects.waitingOnYou'), matches: i => !i.resolved && i.state === 'needs-you' },
    { label: tr('projects.working'), matches: i => (i.state === 'working' || i.state === 'queued') && !isStalledByOfflineHost(i) },
    // Reply finished, but processes it started still run: not active work.
    { label: tr('projects.finishedStillRunning'), matches: i => i.state === 'residual' && !isStalledByOfflineHost(i) },
    { label: tr('projects.offline3'), matches: isStalledByOfflineHost },
    { label: tr('projects.idle'), matches: i => !i.resolved && i.state === 'done' && !hasPullRequestsToReview(i.pullRequests) },
    // Stop interrupts a chat; it does not resolve it.
    { label: tr('projects.stopped'), matches: i => !i.resolved && i.state === 'cancelled' },
    { label: REMINDER_GROUP, collapsed: true, matches: i => !!i.remindAt },
    { label: tr('projects.resolved'), collapsed: true, matches: i => !!i.resolved },
];

export const DATE_GROUPS = [tr('projects.today'), tr('projects.yesterday'), tr('projects.previous7Days'), tr('projects.previous30Days'), tr('projects.older')] as const;

/** Which date group a time falls in, by local calendar day. */
export function dateGroup(iso: string | undefined, now = Date.now()): typeof DATE_GROUPS[number] {
    const t = Date.parse(iso ?? '');
    if (!Number.isFinite(t)) return tr('projects.older');
    const day = (ms: number) => { const d = new Date(ms); d.setHours(0, 0, 0, 0); return d.getTime(); };
    const days = Math.round((day(now) - day(t)) / 86_400_000);
    if (days <= 0) return tr('projects.today');
    if (days === 1) return tr('projects.yesterday');
    if (days < 7) return tr('projects.previous7Days');
    if (days < 30) return tr('projects.previous30Days');
    return tr('projects.older');
}

export interface ThreadGroup { label: string; collapsed: boolean; items: ThreadItem[] }

/** Rows a group shows before its "Show more" button. */
export const GROUP_PAGE_SIZE = 5;

/** Newest pin first; threads pinned at the same time keep their order. */
function byPinTime(items: readonly ThreadItem[]): ThreadItem[] {
    const pinTime = (i: ThreadItem) => Date.parse(i.pinnedAt ?? '') || 0;
    return [...items].sort((a, b) => pinTime(b) - pinTime(a));
}

/**
 * Filter by a search query (title or subtitle), sort newest first by the chosen time, and group by stage, by date, or
 * not at all.
 */
export function groupThreads(items: readonly ThreadItem[], query: string, view: ThreadViewOptions = DEFAULT_THREAD_VIEW, now = Date.now()): ThreadGroup[] {
    const q = query.trim().toLowerCase();
    const matched = q ? items.filter(i => i.title.toLowerCase().includes(q) || i.subtitle.toLowerCase().includes(q)) : items;
    const at = (i: ThreadItem) => (view.sortBy === 'created' ? i.startedAt ?? i.activityAt : i.activityAt);
    const time = (i: ThreadItem) => { const t = Date.parse(at(i) ?? ''); return Number.isFinite(t) ? t : 0; };
    const all = [...matched].sort((a, b) => time(b) - time(a));
    const pinned = byPinTime(all.filter(i => i.pinnedAt));
    const sorted = all.filter(i => !i.pinnedAt);
    const pinnedGroup: ThreadGroup[] = [{ label: PINNED_GROUP, collapsed: false, items: pinned }];
    let groups: ThreadGroup[];
    if (view.groupBy === 'none') groups = [{ label: '', collapsed: false, items: [...pinned, ...sorted] }];
    else if (view.groupBy === 'date') groups = DATE_GROUPS.map(label => ({ label, collapsed: false, items: sorted.filter(i => dateGroup(at(i), now) === label) }));
    else {
        // A set-aside thread shows only under Reminder set, soonest first.
        const due = (i: ThreadItem) => Date.parse(i.remindAt ?? '') || 0;
        groups = THREAD_GROUPS.map(g => ({
            label: g.label, collapsed: g.collapsed === true,
            items: g.label === REMINDER_GROUP
                ? sorted.filter(g.matches).sort((a, b) => due(a) - due(b))
                : sorted.filter(i => !i.remindAt && g.matches(i)),
        }));
    }
    if (view.groupBy !== 'none') groups = [...pinnedGroup, ...groups];
    return groups.filter(g => g.items.length > 0);
}

// ── Actions ──────────────────────────────────────────────────────────────────

/** Row actions; an absent one is not offered. */
export interface ThreadActions {
    onOpen: (id: string) => void;
    onMark?: (id: string, resolved: boolean) => void;
    /** Local chats only (not sandbox threads). */
    onPopOut?: (id: string) => void;
    onRename?: (id: string, title: string) => Promise<void>;
    onArchive?: (ids: string[]) => void;
    /** Mark a finished local chat read or unread. */
    onMarkRead?: (id: string, read: boolean) => void;
    /** Open an artifact shown on a row. */
    onOpenArtifact?: (artifact: ThreadArtifact) => void;
    /** Set the thread aside for `days` (0 cancels its reminder). */
    onRemind?: (id: string, days: number) => void;
    /** Pin or unpin the thread (local chats and sandbox threads alike). */
    onPin?: (id: string, pinned: boolean) => void;
}

/** The "Remind me" choices on a row's ⋯ menu, in days. */
export const REMINDER_CHOICES: ReadonlyArray<{ id: string; label: string; days: number }> = [
    { id: 'remind-1', label: tr('projects.remindMeTomorrow'), days: 1 },
    { id: 'remind-3', label: tr('projects.remindMeIn3Days'), days: 3 },
    { id: 'remind-7', label: tr('projects.remindMeNextWeek'), days: 7 },
];

/** "Fri", or "Dec 22" when it is more than a week out: when a reminder comes due. */
export function reminderLabel(iso: string, now = Date.now()): string {
    const t = Date.parse(iso);
    if (!Number.isFinite(t)) return '';
    const d = new Date(t);
    return t - now < 6 * 86_400_000
        ? d.toLocaleDateString(locale, { weekday: 'short' })
        : d.toLocaleDateString(locale, { month: 'short', day: 'numeric' });
}

/** Sandbox threads live on another server: only Pin, Resolve / Reopen and reminders apply to them. */
function isLocalChat(item: ThreadItem): boolean {
    return !item.linkId;
}

/** Resolve / Reopen is offered once a thread has stopped. */
export function canResolve(item: ThreadItem): boolean {
    return item.resolved === true || item.state === 'done' || item.state === 'failed' || item.state === 'cancelled';
}

/** A row's ⋯ menu items, in Claude app order (pure, for tests). */
export function threadMenuItems(item: ThreadItem, actions: Omit<ThreadActions, 'onOpen'>): RowMenuItem[] {
    const local = isLocalChat(item);
    const items: RowMenuItem[] = [];
    if (local && actions.onPopOut) items.push({ id: 'popout', label: tr('projects.openInNewWindow'), key: 'o' });
    if (local && actions.onRename) items.push({ id: 'rename', label: tr('common.rename'), key: 'r', separatorBefore: items.length > 0 });
    if (local && actions.onMarkRead && item.unread !== undefined) items.push({ id: 'read', label: item.unread ? tr('projects.markAsRead') : tr('projects.markAsUnread'), key: 'u' });
    if (actions.onPin) items.push({ id: 'pin', label: item.pinnedAt ? tr('projects.unpin') : tr('projects.pin'), key: 'p' });
    if (actions.onMark && canResolve(item)) items.push({ id: 'resolve', label: item.resolved ? tr('projects.reopen') : tr('projects.resolve'), key: 'e' });
    if (actions.onRemind && !item.resolved) {
        if (item.remindAt) items.push({ id: 'remind-0', label: tr('projects.cancelReminder'), separatorBefore: true });
        else REMINDER_CHOICES.forEach((c, i) => items.push({ id: c.id, label: c.label, ...(i === 0 ? { separatorBefore: true } : {}) }));
    }
    if (local && actions.onArchive) items.push({ id: 'archive', label: tr('common.archive'), key: 'a', separatorBefore: true });
    return items;
}

// ── View ─────────────────────────────────────────────────────────────────────

const GROUP_BY_LABELS: Record<ThreadGroupBy, string> = { status: tr('projects.status'), date: tr('projects.date'), none: tr('common.none') };
const SORT_BY_LABELS: Record<ThreadSortBy, string> = { updated: tr('projects.dateUpdated'), created: tr('projects.dateCreated') };

function ViewOptionsButton({ view, onChange }: { view: ThreadViewOptions; onChange: (view: ThreadViewOptions) => void }) {
    const [open, setOpen] = useState(false);
    const ref = useRef<HTMLDivElement>(null);
    useDismiss(open, [ref], () => setOpen(false));
    const option = (selected: boolean, label: string, onClick: () => void, testId: string) => (
        <button type="button" role="menuitemradio" aria-checked={selected} onClick={onClick} data-testid={testId}
            className="flex w-full items-center justify-between rounded-md px-2.5 py-1 text-left text-[12.5px] hover:bg-[#e8e8e8] dark:hover:bg-[#37373d]">
            <span>{label}</span>{selected && <span aria-hidden="true">✓</span>}
        </button>
    );
    const isDefault = view.groupBy === DEFAULT_THREAD_VIEW.groupBy && view.sortBy === DEFAULT_THREAD_VIEW.sortBy;
    return (
        <div ref={ref} className="relative flex-none">
            <button type="button" onClick={() => setOpen(o => !o)} aria-label={tr('projects.viewOptions')} aria-haspopup="menu" aria-expanded={open} title={tr('projects.viewOptions')}
                data-testid="projects-thread-view-btn"
                className={cn('flex h-[30px] w-[30px] items-center justify-center rounded-lg text-[#616161] hover:bg-[#ececec] dark:text-[#a0a0a0] dark:hover:bg-[#2a2d2e]', (open || !isDefault) && 'bg-[#ececec] dark:bg-[#2a2d2e]')}>
                <svg aria-hidden="true" width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round"><path d="M2.5 4h11M4.5 8h7M6.5 12h3" /></svg>
            </button>
            {open && (
                <div role="menu" aria-label={tr('projects.viewOptions')} data-testid="projects-thread-view-menu"
                    className="absolute right-0 top-9 z-[1002] w-[200px] rounded-[10px] border border-[#d0d0d0] bg-white p-1 shadow-xl dark:border-[#3c3c3c] dark:bg-[#252526]">
                    <div className="px-2.5 pb-0.5 pt-1 text-[11px] text-[#8a8a8a]">{tr('projects.groupBy')}</div>
                    {(Object.keys(GROUP_BY_LABELS) as ThreadGroupBy[]).map(g => option(view.groupBy === g, GROUP_BY_LABELS[g], () => onChange({ ...view, groupBy: g }), `projects-thread-group-${g}`))}
                    <div className="mx-1.5 my-1 h-px bg-[#e0e0e0] dark:bg-[#3c3c3c]" />
                    <div className="px-2.5 pb-0.5 pt-1 text-[11px] text-[#8a8a8a]">{tr('projects.sortBy')}</div>
                    {(Object.keys(SORT_BY_LABELS) as ThreadSortBy[]).map(s => option(view.sortBy === s, SORT_BY_LABELS[s], () => onChange({ ...view, sortBy: s }), `projects-thread-sort-${s}`))}
                    <div className="mx-1.5 my-1 h-px bg-[#e0e0e0] dark:bg-[#3c3c3c]" />
                    <button type="button" role="menuitem" disabled={isDefault} onClick={() => onChange(DEFAULT_THREAD_VIEW)} data-testid="projects-thread-view-reset"
                        className="w-full rounded-md px-2.5 py-1 text-left text-[12.5px] hover:bg-[#e8e8e8] disabled:text-[#a0a0a0] disabled:hover:bg-transparent dark:hover:bg-[#37373d]">
                        {tr('projects.resetToDefaults')}
                    </button>
                </div>
            )}
        </div>
    );
}

/** The small filled pin a pinned thread's row shows beside its time. */
export function PinGlyph({ size = 11, className }: { size?: number; className?: string }) {
    return (
        <svg role="img" aria-label={tr('projects.pinned2')} data-testid="projects-thread-pinned" width={size} height={size} viewBox="0 0 16 16"
            className={cn('flex-none', className)} fill="currentColor" stroke="currentColor" strokeWidth="1.4" strokeLinejoin="round">
            <path d="M6 2h4l-.5 4 2.5 2.5H4L6.5 6zM8 8.5V14" />
        </svg>
    );
}

/** Inline title field that replaces a row's title. Enter saves, Escape or an unchanged title cancels. */
function RenameField({ title, onSubmit, onDone }: { title: string; onSubmit: (title: string) => Promise<void>; onDone: () => void }) {
    const [value, setValue] = useState(title);
    const [error, setError] = useState<string | null>(null);
    const ref = useRef<HTMLInputElement>(null);
    useEffect(() => { ref.current?.focus(); ref.current?.select(); }, []);
    const submit = () => {
        const next = value.trim();
        if (!next || next === title) { onDone(); return; }
        onSubmit(next).then(onDone, err => setError(err instanceof Error ? err.message : tr('projects.couldNotRename')));
    };
    return (
        <span className="flex min-w-0 flex-1 flex-col">
            <input ref={ref} value={value} onChange={e => setValue(e.target.value)} aria-label={tr('projects.threadTitle')} data-testid="projects-thread-rename-input" maxLength={80}
                onKeyDown={e => { e.stopPropagation(); if (e.key === 'Enter') submit(); if (e.key === 'Escape') onDone(); }} onBlur={submit}
                className="w-full rounded-md border border-[#5b4bdb] bg-white px-1.5 py-0.5 text-[13px] outline-none dark:bg-[#252526]" />
            {error && <span role="alert" className="text-[11.5px] text-[#dc2626]">{error}</span>}
        </span>
    );
}

export function ThreadList({ items: storedItems, taskId, actions, moreResolved = false, headerAction }: { items: ThreadItem[]; taskId: string | null; actions: ThreadActions; moreResolved?: boolean; headerAction?: React.ReactNode }) {
    const items = useThreadHostStates(useLivePullRequestStates(storedItems));
    const [query, setQuery] = useState('');
    const [view, setView] = useState<ThreadViewOptions>(() => readThreadView());
    const [collapsed, setCollapsed] = useState<Set<string>>(() => new Set(THREAD_GROUPS.filter(g => g.collapsed).map(g => g.label)));
    const [renaming, setRenaming] = useState<string | null>(null);
    // Groups showing every row instead of the first GROUP_PAGE_SIZE.
    const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set());
    const showAll = (label: string, all: boolean) => setExpanded(prev => {
        const next = new Set(prev);
        if (all) next.add(label); else next.delete(label);
        return next;
    });
    const groups = groupThreads(items, query, view);
    const motion = useThreadRowMotion(items);

    // A search shows its matches in every group, Resolved too: groups start
    // open while searching, and toggling one then lasts only for that search.
    const searching = query.trim() !== '';
    const [searchCollapsed, setSearchCollapsed] = useState<Set<string>>(() => new Set());
    useEffect(() => { if (!searching) setSearchCollapsed(new Set()); }, [searching]);
    const isCollapsed = (label: string) => (searching ? searchCollapsed : collapsed).has(label);

    const changeView = (next: ThreadViewOptions) => { setView(next); writeThreadView(next); };
    const toggleGroup = (label: string) => (searching ? setSearchCollapsed : setCollapsed)(prev => {
        const next = new Set(prev);
        if (next.has(label)) next.delete(label); else next.add(label);
        return next;
    });
    const runMenu = (item: ThreadItem, id: string) => {
        if (id === 'popout') actions.onPopOut?.(item.id);
        else if (id === 'rename') setRenaming(item.id);
        else if (id === 'read') actions.onMarkRead?.(item.id, !!item.unread);
        else if (id === 'pin') actions.onPin?.(item.id, !item.pinnedAt);
        else if (id === 'resolve') actions.onMark?.(item.id, !item.resolved);
        else if (id === 'archive') actions.onArchive?.([item.id]);
        else if (id.startsWith('remind-')) actions.onRemind?.(item.id, Number(id.slice('remind-'.length)));
    };

    return (
        <div className="relative flex min-h-0 flex-1 flex-col">
            <div className="flex flex-none items-center gap-1 p-2">
                <input type="search" value={query} onChange={e => setQuery(e.target.value)} placeholder={tr('projects.searchThreads')} aria-label={tr('projects.searchThreads')}
                    data-testid="projects-panel-search"
                    className="min-w-0 flex-1 rounded-lg border border-[#e0e0e0] bg-white px-3 py-1.5 text-[12.5px] outline-none focus:border-[#5b4bdb] dark:border-[#3c3c3c] dark:bg-[#252526]" />
                {headerAction}
                <ViewOptionsButton view={view} onChange={changeView} />
            </div>
            <div className="relative min-h-0 flex-1 overflow-y-auto px-2 pb-2" data-testid="projects-panel-threads">
                {groups.length === 0 && (
                    <div className="px-2 py-3 text-[12.5px] text-[#616161] dark:text-[#a0a0a0]">{query ? tr('projects.noThreadsMatch') : tr('projects.noThreadsYet')}</div>
                )}
                {groups.map(group => (
                    <div key={group.label || 'all'} data-testid="projects-panel-group">
                        {group.label && (
                            <button type="button" ref={motion.ref('header', group.label)} onClick={() => toggleGroup(group.label)} aria-expanded={!isCollapsed(group.label)}
                                className="flex w-full items-center gap-1 px-2 pb-1 pt-2.5 text-[12px] text-[#616161] dark:text-[#a0a0a0]">
                                <span>{group.label} · {group.items.length}{moreResolved && group.label === tr('projects.resolved') ? '+' : ''}</span>
                                <span aria-hidden="true" className="text-[10px]">{isCollapsed(group.label) ? '›' : '⌄'}</span>
                            </button>
                        )}
                        {!(group.label && isCollapsed(group.label)) && (expanded.has(group.label) ? group.items : group.items.slice(0, GROUP_PAGE_SIZE)).map(item => {
                            const menuItems = threadMenuItems(item, actions);
                            return (
                                <div key={item.id} ref={motion.ref('row', item.id)} data-testid="projects-panel-thread-item"
                                    className={cn('group/thread relative flex items-start rounded-lg hover:bg-[#ececec] dark:hover:bg-[#2a2d2e]',
                                        item.id === taskId && 'bg-[#e8e8e8] dark:bg-[#2f2f33]')}>
                                    <span ref={motion.ref('dot', item.id)} className="mt-2 flex h-5 w-7 flex-none items-center justify-center"><ThreadStageDot stage={itemStage(item)} failed={item.state === 'failed'} host={item.hostState} /></span>
                                    {renaming === item.id && actions.onRename
                                        ? <span className="flex min-w-0 flex-1 py-2 pr-2"><RenameField title={item.title} onSubmit={title => actions.onRename!(item.id, title)} onDone={() => setRenaming(null)} /></span>
                                        : (
                                            <div className="flex min-w-0 flex-1 flex-col">
                                            <button type="button" onClick={() => actions.onOpen(item.id)} data-testid="projects-panel-thread-row"
                                                className={cn('flex min-w-0 flex-1 items-start gap-2.5 rounded-lg py-2 pr-2 text-left', menuItems.length > 0 && '[@media(hover:none)]:pr-12 [@media(pointer:coarse)]:pr-12')}>
                                                <span className="flex min-w-0 flex-1 flex-col">
                                                    <span className={cn('truncate text-[13px] text-[#1e1e1e] dark:text-[#e0e0e0]', item.unread ? 'font-semibold' : 'font-medium')}>{item.title}</span>
                                                    {item.subtitle && <span data-testid="projects-thread-status" className="truncate text-[12px] text-[#616161] dark:text-[#a0a0a0]">{item.subtitle}</span>}
                                                    <ListStallHint status={item.state === 'working' ? 'running' : undefined} lastOutputAt={item.lastOutputAt} />
                                                </span>
                                                <span className={cn('flex flex-none items-center gap-1.5 text-[11px] text-[#8a8a8a]', menuItems.length > 0 && '[@media(hover:hover)_and_(pointer:fine)]:group-hover/thread:invisible')}>
                                                    {item.unread && <span role="img" aria-label={tr('projects.unread')} data-testid="projects-thread-unread" className="h-2 w-2 rounded-full bg-[#5b4bdb]" />}
                                                    {item.pinnedAt && <PinGlyph />}
                                                    {item.location && <RunLocationIcon location={item.location} testId="projects-thread-location" />}
                                                    {item.remindAt
                                                        ? <span data-testid="projects-thread-reminder">{tr('projects.reminderRemindAt', { remindAt: reminderLabel(item.remindAt) })}</span>
                                                        : timeAgo(item.activityAt)}
                                                </span>
                                            </button>
                                            <ThreadRowOutputs item={item} onOpenArtifact={actions.onOpenArtifact} />
                                            </div>
                                        )}
                                    {menuItems.length > 0 && renaming !== item.id && (
                                        <div className="pointer-events-none absolute right-0 top-1.5 h-6 w-7 [@media(hover:none)]:h-9 [@media(hover:none)]:w-10 [@media(pointer:coarse)]:h-9 [@media(pointer:coarse)]:w-10">
                                            <RowMenuButton items={menuItems} onSelect={id => runMenu(item, id)} name={item.title} revealClassName="group-hover/thread:pointer-events-auto group-hover/thread:opacity-100"
                                                buttonTestId="projects-thread-menu-btn" menuTestId="projects-thread-menu" itemTestIdPrefix="projects-thread-menu-" />
                                        </div>
                                    )}
                                </div>
                            );
                        })}
                        {!(group.label && isCollapsed(group.label)) && group.items.length > GROUP_PAGE_SIZE && (
                            <button type="button" onClick={() => showAll(group.label, !expanded.has(group.label))} data-testid="projects-thread-show-more"
                                className="mx-auto block rounded-md px-2 py-1 text-[12.5px] text-[#1e1e1e] hover:bg-[#ececec] dark:text-[#e0e0e0] dark:hover:bg-[#2a2d2e]">
                                {expanded.has(group.label) ? tr('common.showLess') : tr('common.showMore')}
                            </button>
                        )}
                    </div>
                ))}
            </div>
        </div>
    );
}

/** An artifact a thread saved, as its row lists it. */
export interface ThreadArtifact {
    id: string;
    title: string;
    /** markdown, code, svg, excalidraw, html or image; picks the icon. */
    kind?: string;
    /** Where it is stored when not in the project's own workspace: a sandbox's workspace, and the server that hosts it. */
    source?: { workspaceId: string; baseUrl?: string; selectionId?: string };
    /** The record revision, so a cached thumbnail redraws when the artifact changes. */
    revision?: number;
}

const ARTIFACT_ICON = <svg aria-hidden="true" width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4"><rect x="5" y="2" width="8.5" height="10" rx="1.5" /><path d="M3 5v8a1.5 1.5 0 0 0 1.5 1.5H10" /></svg>;
const KIND_ICONS: Record<string, React.ReactNode> = {
    markdown: <svg aria-hidden="true" width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4"><path d="M4 1.75h5.5L12.5 4.75v9.5H4z" /><path d="M6 7.5h4.5M6 10h4.5" /></svg>,
    html: <svg aria-hidden="true" width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4"><rect x="1.75" y="2.75" width="12.5" height="10.5" rx="1.5" /><path d="M1.75 5.75h12.5" /></svg>,
    code: <svg aria-hidden="true" width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4"><path d="M5.5 4.5 2 8l3.5 3.5M10.5 4.5 14 8l-3.5 3.5" /></svg>,
    image: <svg aria-hidden="true" width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4"><rect x="1.75" y="2.75" width="12.5" height="10.5" rx="1.5" /><circle cx="5.5" cy="6.25" r="1.25" /><path d="m2 12 4-4 3 3 2-2 3 3" /></svg>,
};
KIND_ICONS.svg = KIND_ICONS.image;
KIND_ICONS.excalidraw = KIND_ICONS.image;

/** The icon for an artifact's kind (the generic artifact icon when unknown). */
export function artifactIcon(kind?: string): React.ReactNode {
    return (kind && KIND_ICONS[kind]) || ARTIFACT_ICON;
}

/** A row's outputs under its status line: its PRs with CI state, and a chip that lists its artifacts. */
function ThreadRowOutputs({ item, onOpenArtifact }: { item: ThreadItem; onOpenArtifact?: (artifact: ThreadArtifact) => void }) {
    const prs = [
        ...(item.pullRequests ?? []).map(pr => ({ key: pr.url, ref: { url: pr.url, name: pr.name, state: pr.state } })),
        ...(item.boundPrs ?? []).map(pr => ({ key: `${pr.workspaceId}#${pr.number}`, ref: pr })),
    ];
    const artifacts = onOpenArtifact ? item.artifacts ?? [] : [];
    if (prs.length === 0 && artifacts.length === 0 && !item.fixLink) return null;
    return (
        <div className="-mt-1 flex flex-col gap-1 pb-2 pr-2" data-testid="projects-thread-outputs">
            {item.fixLink && (
                <a href={item.fixLink.href} data-testid="projects-thread-fix-link"
                    className="w-fit text-[11.5px] text-[#0066b8] underline hover:text-[#005a9e] dark:text-[#4fc1ff]">{item.fixLink.label}</a>
            )}
            {prs.length > 0 && (
                <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-0.5">
                    <ThreadPrList prs={prs} />
                </div>
            )}
            {artifacts.length > 0 && <ThreadArtifactTiles artifacts={artifacts} onOpen={onOpenArtifact!} />}
        </div>
    );
}

/** Row tiles shown before the rest go behind a "+N" tile. */
const ROW_TILES = 3;

/** A row's artifacts as first-page thumbnail tiles; past three, a "+N" tile lists them all. */
function ThreadArtifactTiles({ artifacts, onOpen }: { artifacts: ThreadArtifact[]; onOpen: (artifact: ThreadArtifact) => void }) {
    const shown = artifacts.length > ROW_TILES ? artifacts.slice(0, ROW_TILES) : artifacts;
    const rest = artifacts.length - shown.length;
    return (
        <div role="list" aria-label={tr('projects.artifacts')} data-testid="projects-thread-artifacts" className="flex min-w-0 items-start gap-1.5">
            {shown.map(a => (
                <div role="listitem" key={a.id} className="w-[84px] min-w-0">
                    <button type="button" onClick={() => onOpen(a)} title={a.title || tr('projects.untitled')} data-testid={`projects-thread-artifact-tile-${a.id}`}
                        className="group block w-full rounded-md text-left outline-none focus-visible:ring-2 focus-visible:ring-[#8b7cf6]">
                        <span className="block rounded-md group-hover:ring-2 group-hover:ring-[#ede9fe] dark:group-hover:ring-[#3b3360]">
                            <ArtifactThumbnail artifact={a} workspaceId={a.source?.workspaceId} width={84} height={54} fallback={artifactIcon(a.kind)} />
                        </span>
                        <span className="mt-0.5 block truncate text-[10.5px] text-[#616161] dark:text-[#a0a0a0]">{a.title || tr('projects.untitled')}</span>
                    </button>
                </div>
            ))}
            {rest > 0 && (
                <HoverCard openOnClick testId="projects-thread-artifacts-trigger" className="inline-flex"
                    card={close => <ThreadArtifactsCard artifacts={artifacts} onOpen={artifact => { close(); onOpen(artifact); }} />}>
                    <button type="button" aria-haspopup="true" aria-label={tr('projects.countArtifacts', { count: artifacts.length })} data-testid="projects-thread-artifacts-more"
                        className="flex h-[54px] w-[54px] items-center justify-center rounded-md border border-[#e0e0e0] bg-[#fafafa] text-[12px] text-[#616161] hover:bg-[#ececec] dark:border-[#3c3c3c] dark:bg-[#252526] dark:text-[#a0a0a0] dark:hover:bg-[#2a2d2e]">
                        +{rest}
                    </button>
                </HoverCard>
            )}
        </div>
    );
}

/** The hover card on a row's "+N" artifacts tile: each artifact, newest first as given, opens on click. */
function ThreadArtifactsCard({ artifacts, onOpen }: { artifacts: ThreadArtifact[]; onOpen: (artifact: ThreadArtifact) => void }) {
    return (
        <div className="-mx-2 -my-1 w-[260px] max-w-full" data-testid="projects-thread-artifacts-card">
            <div className="px-2 pb-1 pt-0.5 text-[11.5px] font-medium text-[#8a8a8a]">
                {artifacts.length === 1 ? tr('projects.n1Artifact') : tr('projects.countArtifacts', { count: artifacts.length })}
            </div>
            <ul role="list" aria-label={tr('projects.artifacts')} className="max-h-[260px] overflow-y-auto overscroll-contain" data-testid="projects-thread-artifacts-list">
                {artifacts.map(a => (
                    <li key={a.id}>
                        <button type="button" onClick={() => onOpen(a)} data-testid={`projects-thread-artifact-${a.id}`}
                            className="flex w-full min-w-0 items-center gap-2 rounded-md px-2 py-1.5 text-left text-[13px] text-[#1e1e1e] outline-none hover:bg-[#f0efec] focus-visible:bg-[#f0efec] dark:text-[#e0e0e0] dark:hover:bg-[#363633] dark:focus-visible:bg-[#363633]">
                            <ArtifactThumbnail artifact={a} workspaceId={a.source?.workspaceId} width={56} height={36} fallback={artifactIcon(a.kind)} />
                            <span className="min-w-0 flex-1 truncate">{a.title || tr('projects.untitled')}</span>
                        </button>
                    </li>
                ))}
            </ul>
        </div>
    );
}

/**
 * An opened thread's outputs bar: one pill per artifact on a single line, or nothing. What does not fit folds into a
 * "+N" button that lists them all.
 */
export function ThreadOutputsBar({ item, onOpenArtifact }: { item: ThreadItem; onOpenArtifact?: (artifact: ThreadArtifact) => void }) {
    const artifacts = onOpenArtifact ? item.artifacts ?? [] : [];
    const barRef = useRef<HTMLDivElement>(null);
    // null = measuring: every pill is drawn once so its width can be read.
    const [fit, setFit] = useState<number | null>(null);
    const measuredWidth = useRef(0);
    const ids = artifacts.map(a => a.id + a.title).join('\n');
    useLayoutEffect(() => { setFit(null); }, [ids]);
    useLayoutEffect(() => {
        const bar = barRef.current;
        if (fit !== null || !bar) return;
        const widths = Array.from(bar.children, c => (c as HTMLElement).offsetWidth);
        const avail = bar.clientWidth;
        measuredWidth.current = avail;
        const total = widths.reduce((sum, w) => sum + w + OUTPUT_GAP, -OUTPUT_GAP);
        let used = OUTPUT_MORE_WIDTH;
        let count = 0;
        if (avail > 0 && total > avail) {
            while (count < widths.length && used + widths[count] + OUTPUT_GAP <= avail) used += widths[count++] + OUTPUT_GAP;
        } else count = widths.length;
        setFit(count);
    }, [fit]);
    useEffect(() => {
        const bar = barRef.current;
        if (!bar || typeof ResizeObserver === 'undefined') return;
        const observer = new ResizeObserver(() => { if (bar.clientWidth !== measuredWidth.current) setFit(null); });
        observer.observe(bar);
        return () => observer.disconnect();
    });
    if (artifacts.length === 0) return null;
    const shown = fit === null ? artifacts : artifacts.slice(0, fit);
    const rest = artifacts.length - shown.length;
    return (
        <div ref={barRef} role="list" aria-label={tr('projects.outputs')} data-testid="projects-thread-outputs-bar" className="flex min-w-0 flex-nowrap items-center gap-x-3 overflow-hidden py-0.5">
            {shown.map(a => (
                <span role="listitem" key={a.id} className="min-w-0 shrink-0">
                    <button type="button" onClick={() => onOpenArtifact!(a)} data-testid="projects-thread-outputs-artifact" title={a.title || tr('projects.untitled')}
                        className="inline-flex max-w-[200px] items-center gap-1 rounded-full border border-[#e0e0e0] px-2 py-0.5 text-[11.5px] text-[#1e1e1e] hover:bg-[#ececec] dark:border-[#3c3c3c] dark:text-[#e0e0e0] dark:hover:bg-[#2a2d2e]">
                        {artifactIcon(a.kind)}<span className="truncate">{a.title || tr('projects.untitled')}</span>
                    </button>
                </span>
            ))}
            {rest > 0 && (
                <HoverCard openOnClick testId="projects-thread-outputs-trigger" className="inline-flex shrink-0"
                    card={close => <ThreadArtifactsCard artifacts={artifacts} onOpen={artifact => { close(); onOpenArtifact!(artifact); }} />}>
                    <button type="button" aria-haspopup="true" aria-label={tr('projects.countArtifacts', { count: artifacts.length })} data-testid="projects-thread-outputs-more"
                        className="inline-flex items-center rounded-full border border-[#e0e0e0] px-2 py-0.5 text-[11.5px] text-[#616161] hover:bg-[#ececec] dark:border-[#3c3c3c] dark:text-[#a0a0a0] dark:hover:bg-[#2a2d2e]">
                        +{rest}
                    </button>
                </HoverCard>
            )}
        </div>
    );
}

// gap-x-3, and room kept for the "+N" button.
const OUTPUT_GAP = 12;
const OUTPUT_MORE_WIDTH = 52;
