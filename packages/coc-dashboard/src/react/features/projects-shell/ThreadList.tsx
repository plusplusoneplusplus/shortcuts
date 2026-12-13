/**
 * ThreadList — the Threads tab's list in the Projects look, like the Claude
 * app's: a search box with view options (group by status, date or nothing;
 * sort by last update or creation), groups of thread rows, a ⋯ menu on each
 * row (open in a new window, rename, mark read or unread, pin, resolve,
 * archive), a blue dot on threads with an unread result, and checkboxes that
 * select several rows for one bulk Resolve or Archive.
 */

import { createContext, useContext, useEffect, useRef, useState } from 'react';
import { cn } from '../../ui';
import { ThreadStateDot } from './ThreadStateDot';
import { RowMenuButton, type RowMenuItem } from './RowMenu';
import { ThreadPrChip } from './ThreadPrChip';
import { hasPullRequestsToReview, pinKey, timeAgo, type ShellChat, type ThreadResolution } from './projectsModel';
import type { RemoteProjectChat, SandboxPullRequestState } from '@plusplusoneplusplus/coc-client';
import { useReposOptional } from '../../contexts/ReposContext';
import { findWorkspaceForPr, loadLinkChip, loadPrChip, prChipKey, readLinkChip, useLinkChipsVersion, type PrChipData } from '../../shared/link-chips/linkChipData';
import { parsePrLinkHref } from '../../shared/link-chips/linkChipModel';

export interface ThreadItem {
    id: string;
    title: string;
    /** Second line: the latest reply (the live status line), else the opening prompt or which chat started this thread. */
    subtitle: string;
    state: ShellChat['state'];
    activityAt?: string;
    /** When the thread started (Sort by: Date created). */
    startedAt?: string;
    /** Set for a thread running in a project sandbox: its link id. */
    linkId?: string;
    /** For another chat in that sandbox (one the linked chat started): its process id. */
    processId?: string;
    /** Pull requests the thread opened (sandbox threads). */
    pullRequests?: RemoteProjectChat['pullRequests'];
    /** Pull requests bound to a local chat, by repo workspace and number (shown only; they don't move the row's group). */
    boundPrs?: Array<{ workspaceId: string; number: string }>;
    /** Artifacts the thread saved, newest first: a count chip on the row that lists them. */
    artifacts?: Array<{ id: string; title: string }>;
    /** The thread's last Resolve / Reopen. */
    resolution?: ThreadResolution;
    /** Shown under Resolved (see {@link isThreadResolved}). */
    resolved?: boolean;
    /** A finished local chat whose last result has not been read; undefined when read state does not apply. */
    unread?: boolean;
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
 * Each row PR's state as this dashboard last read it from GitHub / Azure DevOps
 * (the link-chip cache, through a registered workspace for the PR's repo),
 * wins over the sandbox host's stored state, so a PR merged by hand shows as
 * merged, and the thread leaves Ready for review, even when the host has not
 * re-read it yet or runs an older CoC. PRs already merged or closed are not re-read.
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
    const repos = useReposOptional()?.repos;
    useLinkChipsVersion();
    const targets = new Map<string, () => Promise<PrChipData>>();
    for (const item of items) {
        for (const pr of item.pullRequests ?? []) {
            if (pr.state === 'merged' || pr.state === 'closed') continue;
            const ref = parsePrLinkHref(pr.url);
            const repo = ref && repos ? findWorkspaceForPr(ref, repos) : null;
            if (ref && repo) targets.set(prChipKey(ref), () => loadPrChip(ref, repo));
        }
    }
    const keys = [...targets.keys()].sort().join('\n');
    useEffect(() => {
        for (const [key, load] of targets) loadLinkChip(key, load);
        // `targets` is derived from `keys`; reloading on its identity would refetch every render.
    }, [keys]);
    return withLivePullRequestStates(items, url => {
        const ref = parsePrLinkHref(url);
        if (!ref || !targets.has(prChipKey(ref))) return undefined;
        const entry = readLinkChip<PrChipData>(prChipKey(ref));
        return entry.status === 'ready' ? entry.value.state : undefined;
    });
}

/** The overview's stages, top to bottom. Resolved starts collapsed. */
export const THREAD_GROUPS: Array<{ label: string; collapsed?: boolean; matches: (item: ThreadItem) => boolean }> = [
    { label: 'Ready for review', matches: i => !i.resolved && i.state === 'done' && hasPullRequestsToReview(i.pullRequests) },
    { label: 'Waiting on you', matches: i => !i.resolved && (i.state === 'needs-you' || i.state === 'failed') },
    { label: 'Working', matches: i => i.state === 'working' || i.state === 'queued' },
    { label: 'Idle', matches: i => !i.resolved && i.state === 'done' && !hasPullRequestsToReview(i.pullRequests) },
    { label: 'Resolved', collapsed: true, matches: i => i.state === 'cancelled' || !!i.resolved },
];

export const DATE_GROUPS = ['Today', 'Yesterday', 'Previous 7 days', 'Previous 30 days', 'Older'] as const;

/** Which date group a time falls in, by local calendar day. */
export function dateGroup(iso: string | undefined, now = Date.now()): typeof DATE_GROUPS[number] {
    const t = Date.parse(iso ?? '');
    if (!Number.isFinite(t)) return 'Older';
    const day = (ms: number) => { const d = new Date(ms); d.setHours(0, 0, 0, 0); return d.getTime(); };
    const days = Math.round((day(now) - day(t)) / 86_400_000);
    if (days <= 0) return 'Today';
    if (days === 1) return 'Yesterday';
    if (days < 7) return 'Previous 7 days';
    if (days < 30) return 'Previous 30 days';
    return 'Older';
}

export interface ThreadGroup { label: string; collapsed: boolean; items: ThreadItem[] }

/** Rows a group shows before its "Show more" button. */
export const GROUP_PAGE_SIZE = 5;

/**
 * Filter by a search query (title or subtitle), sort newest first by the
 * chosen time, and group by stage, by date, or not at all. Empty groups are
 * dropped; with no grouping the one group has an empty label.
 */
export function groupThreads(items: readonly ThreadItem[], query: string, view: ThreadViewOptions = DEFAULT_THREAD_VIEW, now = Date.now()): ThreadGroup[] {
    const q = query.trim().toLowerCase();
    const matched = q ? items.filter(i => i.title.toLowerCase().includes(q) || i.subtitle.toLowerCase().includes(q)) : items;
    const at = (i: ThreadItem) => (view.sortBy === 'created' ? i.startedAt ?? i.activityAt : i.activityAt);
    const time = (i: ThreadItem) => { const t = Date.parse(at(i) ?? ''); return Number.isFinite(t) ? t : 0; };
    const sorted = [...matched].sort((a, b) => time(b) - time(a));
    let groups: ThreadGroup[];
    if (view.groupBy === 'none') groups = [{ label: '', collapsed: false, items: sorted }];
    else if (view.groupBy === 'date') groups = DATE_GROUPS.map(label => ({ label, collapsed: false, items: sorted.filter(i => dateGroup(at(i), now) === label) }));
    else groups = THREAD_GROUPS.map(g => ({ label: g.label, collapsed: g.collapsed === true, items: sorted.filter(g.matches) }));
    return groups.filter(g => g.items.length > 0);
}

// ── Actions ──────────────────────────────────────────────────────────────────

/** The shell's sidebar pins, so a thread can be pinned from its row. */
export const ProjectPinsContext = createContext<{ pinned: readonly string[]; togglePin: (key: string) => void } | null>(null);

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
    onOpenArtifact?: (id: string, title: string) => void;
}

/** Sandbox threads live on another server: only Resolve / Reopen applies to them. */
function isLocalChat(item: ThreadItem): boolean {
    return !item.linkId;
}

/** Resolve / Reopen is offered once a thread has stopped. */
export function canResolve(item: ThreadItem): boolean {
    return item.resolved === true || item.state === 'done' || item.state === 'failed' || item.state === 'cancelled';
}

/** A row's ⋯ menu items, in Claude app order (pure, for tests). */
export function threadMenuItems(item: ThreadItem, actions: Omit<ThreadActions, 'onOpen'>, pinned: boolean | null): RowMenuItem[] {
    const local = isLocalChat(item);
    const items: RowMenuItem[] = [];
    if (local && actions.onPopOut) items.push({ id: 'popout', label: 'Open in new window', key: 'o' });
    if (local && actions.onRename) items.push({ id: 'rename', label: 'Rename', key: 'r', separatorBefore: items.length > 0 });
    if (local && actions.onMarkRead && item.unread !== undefined) items.push({ id: 'read', label: item.unread ? 'Mark as read' : 'Mark as unread', key: 'u' });
    if (local && pinned !== null) items.push({ id: 'pin', label: pinned ? 'Unpin' : 'Pin', key: 'p' });
    if (actions.onMark && canResolve(item)) items.push({ id: 'resolve', label: item.resolved ? 'Reopen' : 'Resolve', key: 'e' });
    if (local && actions.onArchive) items.push({ id: 'archive', label: 'Archive', key: 'a', separatorBefore: true });
    return items;
}

// ── View ─────────────────────────────────────────────────────────────────────

const GROUP_BY_LABELS: Record<ThreadGroupBy, string> = { status: 'Status', date: 'Date', none: 'None' };
const SORT_BY_LABELS: Record<ThreadSortBy, string> = { updated: 'Date updated', created: 'Date created' };

function ViewOptionsButton({ view, onChange }: { view: ThreadViewOptions; onChange: (view: ThreadViewOptions) => void }) {
    const [open, setOpen] = useState(false);
    const ref = useRef<HTMLDivElement>(null);
    useEffect(() => {
        if (!open) return;
        const onDown = (e: MouseEvent) => { if (!ref.current?.contains(e.target as Node)) setOpen(false); };
        const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setOpen(false); };
        document.addEventListener('mousedown', onDown);
        document.addEventListener('keydown', onKey);
        return () => { document.removeEventListener('mousedown', onDown); document.removeEventListener('keydown', onKey); };
    }, [open]);
    const option = (selected: boolean, label: string, onClick: () => void, testId: string) => (
        <button type="button" role="menuitemradio" aria-checked={selected} onClick={onClick} data-testid={testId}
            className="flex w-full items-center justify-between rounded-md px-2.5 py-1 text-left text-[12.5px] hover:bg-[#e8e8e8] dark:hover:bg-[#37373d]">
            <span>{label}</span>{selected && <span aria-hidden="true">✓</span>}
        </button>
    );
    const isDefault = view.groupBy === DEFAULT_THREAD_VIEW.groupBy && view.sortBy === DEFAULT_THREAD_VIEW.sortBy;
    return (
        <div ref={ref} className="relative flex-none">
            <button type="button" onClick={() => setOpen(o => !o)} aria-label="View options" aria-haspopup="menu" aria-expanded={open} title="View options"
                data-testid="projects-thread-view-btn"
                className={cn('flex h-[30px] w-[30px] items-center justify-center rounded-lg text-[#616161] hover:bg-[#ececec] dark:text-[#a0a0a0] dark:hover:bg-[#2a2d2e]', (open || !isDefault) && 'bg-[#ececec] dark:bg-[#2a2d2e]')}>
                <svg aria-hidden="true" width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round"><path d="M2.5 4h11M4.5 8h7M6.5 12h3" /></svg>
            </button>
            {open && (
                <div role="menu" aria-label="View options" data-testid="projects-thread-view-menu"
                    className="absolute right-0 top-9 z-[1002] w-[200px] rounded-[10px] border border-[#d0d0d0] bg-white p-1 shadow-xl dark:border-[#3c3c3c] dark:bg-[#252526]">
                    <div className="px-2.5 pb-0.5 pt-1 text-[11px] text-[#8a8a8a]">Group by</div>
                    {(Object.keys(GROUP_BY_LABELS) as ThreadGroupBy[]).map(g => option(view.groupBy === g, GROUP_BY_LABELS[g], () => onChange({ ...view, groupBy: g }), `projects-thread-group-${g}`))}
                    <div className="mx-1.5 my-1 h-px bg-[#e0e0e0] dark:bg-[#3c3c3c]" />
                    <div className="px-2.5 pb-0.5 pt-1 text-[11px] text-[#8a8a8a]">Sort by</div>
                    {(Object.keys(SORT_BY_LABELS) as ThreadSortBy[]).map(s => option(view.sortBy === s, SORT_BY_LABELS[s], () => onChange({ ...view, sortBy: s }), `projects-thread-sort-${s}`))}
                    <div className="mx-1.5 my-1 h-px bg-[#e0e0e0] dark:bg-[#3c3c3c]" />
                    <button type="button" role="menuitem" disabled={isDefault} onClick={() => onChange(DEFAULT_THREAD_VIEW)} data-testid="projects-thread-view-reset"
                        className="w-full rounded-md px-2.5 py-1 text-left text-[12.5px] hover:bg-[#e8e8e8] disabled:text-[#a0a0a0] disabled:hover:bg-transparent dark:hover:bg-[#37373d]">
                        Reset to defaults
                    </button>
                </div>
            )}
        </div>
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
        onSubmit(next).then(onDone, err => setError(err instanceof Error ? err.message : 'Could not rename.'));
    };
    return (
        <span className="flex min-w-0 flex-1 flex-col">
            <input ref={ref} value={value} onChange={e => setValue(e.target.value)} aria-label="Thread title" data-testid="projects-thread-rename-input" maxLength={80}
                onKeyDown={e => { e.stopPropagation(); if (e.key === 'Enter') submit(); if (e.key === 'Escape') onDone(); }} onBlur={submit}
                className="w-full rounded-md border border-[#0078d4] bg-white px-1.5 py-0.5 text-[13px] outline-none dark:bg-[#252526]" />
            {error && <span role="alert" className="text-[11.5px] text-[#dc2626]">{error}</span>}
        </span>
    );
}

export function ThreadList({ items: storedItems, taskId, actions, moreResolved = false }: { items: ThreadItem[]; taskId: string | null; actions: ThreadActions; moreResolved?: boolean }) {
    const items = useLivePullRequestStates(storedItems);
    const [query, setQuery] = useState('');
    const [view, setView] = useState<ThreadViewOptions>(() => readThreadView());
    const [collapsed, setCollapsed] = useState<Set<string>>(() => new Set(THREAD_GROUPS.filter(g => g.collapsed).map(g => g.label)));
    const [selected, setSelected] = useState<Set<string>>(() => new Set());
    const [renaming, setRenaming] = useState<string | null>(null);
    // Groups showing every row instead of the first GROUP_PAGE_SIZE.
    const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set());
    const showAll = (label: string, all: boolean) => setExpanded(prev => {
        const next = new Set(prev);
        if (all) next.add(label); else next.delete(label);
        return next;
    });
    const pins = useContext(ProjectPinsContext);
    const groups = groupThreads(items, query, view);
    // Rows that disappear (archived, filtered out by a refresh) leave the selection.
    const present = new Set(items.map(i => i.id));
    const selection = items.filter(i => selected.has(i.id));
    useEffect(() => {
        if ([...selected].some(id => !present.has(id))) setSelected(prev => new Set([...prev].filter(id => present.has(id))));
    });

    const changeView = (next: ThreadViewOptions) => { setView(next); writeThreadView(next); };
    const toggleGroup = (label: string) => setCollapsed(prev => {
        const next = new Set(prev);
        if (next.has(label)) next.delete(label); else next.add(label);
        return next;
    });
    const toggleSelected = (id: string) => setSelected(prev => {
        const next = new Set(prev);
        if (next.has(id)) next.delete(id); else next.add(id);
        return next;
    });
    const clearSelection = () => setSelected(new Set());
    const runMenu = (item: ThreadItem, id: string) => {
        if (id === 'popout') actions.onPopOut?.(item.id);
        else if (id === 'rename') setRenaming(item.id);
        else if (id === 'read') actions.onMarkRead?.(item.id, !!item.unread);
        else if (id === 'pin') pins?.togglePin(pinKey({ kind: 'chat', taskId: item.id }));
        else if (id === 'resolve') actions.onMark?.(item.id, !item.resolved);
        else if (id === 'archive') actions.onArchive?.([item.id]);
    };
    const resolvable = selection.filter(i => canResolve(i) && !i.resolved);
    const archivable = selection.filter(isLocalChat);
    const selecting = selection.length > 0;

    return (
        <div className="relative flex min-h-0 flex-1 flex-col">
            <div className="flex flex-none items-center gap-1 p-2">
                <input type="search" value={query} onChange={e => setQuery(e.target.value)} placeholder="Search threads" aria-label="Search threads"
                    data-testid="projects-panel-search"
                    className="min-w-0 flex-1 rounded-lg border border-[#e0e0e0] bg-white px-3 py-1.5 text-[12.5px] outline-none focus:border-[#0078d4] dark:border-[#3c3c3c] dark:bg-[#252526]" />
                <ViewOptionsButton view={view} onChange={changeView} />
            </div>
            <div className={cn('min-h-0 flex-1 overflow-y-auto px-2 pb-2', selecting && 'pb-14')} data-testid="projects-panel-threads">
                {groups.length === 0 && (
                    <div className="px-2 py-3 text-[12.5px] text-[#616161] dark:text-[#a0a0a0]">{query ? 'No threads match.' : 'No threads yet.'}</div>
                )}
                {groups.map(group => (
                    <div key={group.label || 'all'} data-testid="projects-panel-group">
                        {group.label && (
                            <button type="button" onClick={() => toggleGroup(group.label)} aria-expanded={!collapsed.has(group.label)}
                                className="flex w-full items-center gap-1 px-2 pb-1 pt-2.5 text-[12px] text-[#616161] dark:text-[#a0a0a0]">
                                <span>{group.label} · {group.items.length}{moreResolved && group.label === 'Resolved' ? '+' : ''}</span>
                                <span aria-hidden="true" className="text-[10px]">{collapsed.has(group.label) ? '›' : '⌄'}</span>
                            </button>
                        )}
                        {!(group.label && collapsed.has(group.label)) && (expanded.has(group.label) ? group.items : group.items.slice(0, GROUP_PAGE_SIZE)).map(item => {
                            const isSelected = selected.has(item.id);
                            const pinned = pins && isLocalChat(item) ? pins.pinned.includes(pinKey({ kind: 'chat', taskId: item.id })) : null;
                            const menuItems = threadMenuItems(item, actions, pinned);
                            return (
                                <div key={item.id} data-testid="projects-panel-thread-item"
                                    className={cn('group/thread relative flex items-start rounded-lg hover:bg-[#ececec] dark:hover:bg-[#2a2d2e]',
                                        (item.id === taskId || isSelected) && 'bg-[#e8e8e8] dark:bg-[#2f2f33]')}>
                                    {/* The state dot turns into a checkbox on hover, and stays one while any row is selected. */}
                                    <label className="relative mt-2 flex h-5 w-7 flex-none cursor-pointer items-center justify-center" title="Select">
                                        <input type="checkbox" checked={isSelected} onChange={() => toggleSelected(item.id)} aria-label={`Select ${item.title}`}
                                            data-testid="projects-thread-select"
                                            className={cn('h-3.5 w-3.5 cursor-pointer accent-[#0078d4]', !selecting && 'opacity-0 group-hover/thread:opacity-100 focus-visible:opacity-100')} />
                                        {!selecting && <span className="pointer-events-none absolute inset-0 flex items-center justify-center group-hover/thread:opacity-0"><ThreadStateDot state={item.state} /></span>}
                                    </label>
                                    {renaming === item.id && actions.onRename
                                        ? <span className="flex min-w-0 flex-1 py-2 pr-2"><RenameField title={item.title} onSubmit={title => actions.onRename!(item.id, title)} onDone={() => setRenaming(null)} /></span>
                                        : (
                                            <div className="flex min-w-0 flex-1 flex-col">
                                            <button type="button" onClick={() => (selecting ? toggleSelected(item.id) : actions.onOpen(item.id))} data-testid="projects-panel-thread-row"
                                                className="flex min-w-0 flex-1 items-start gap-2.5 rounded-lg py-2 pr-2 text-left">
                                                <span className="flex min-w-0 flex-1 flex-col">
                                                    <span className={cn('truncate text-[13px] text-[#1e1e1e] dark:text-[#e0e0e0]', item.unread ? 'font-semibold' : 'font-medium')}>{item.title}</span>
                                                    {item.subtitle && <span data-testid="projects-thread-status" className="truncate text-[12px] text-[#616161] dark:text-[#a0a0a0]">{item.subtitle}</span>}
                                                </span>
                                                <span className={cn('flex flex-none items-center gap-1.5 text-[11px] text-[#8a8a8a]', menuItems.length > 0 && 'group-hover/thread:invisible')}>
                                                    {item.unread && <span role="img" aria-label="Unread" data-testid="projects-thread-unread" className="h-2 w-2 rounded-full bg-[#0078d4]" />}
                                                    {timeAgo(item.activityAt)}
                                                </span>
                                            </button>
                                            <ThreadRowOutputs item={item} onOpenArtifact={actions.onOpenArtifact} />
                                            </div>
                                        )}
                                    {menuItems.length > 0 && renaming !== item.id && (
                                        <div className="absolute right-0 top-1.5 h-6 w-7">
                                            <RowMenuButton items={menuItems} onSelect={id => runMenu(item, id)} name={item.title} revealClassName="group-hover/thread:opacity-100"
                                                buttonTestId="projects-thread-menu-btn" menuTestId="projects-thread-menu" itemTestIdPrefix="projects-thread-menu-" />
                                        </div>
                                    )}
                                </div>
                            );
                        })}
                        {!(group.label && collapsed.has(group.label)) && group.items.length > GROUP_PAGE_SIZE && (
                            <button type="button" onClick={() => showAll(group.label, !expanded.has(group.label))} data-testid="projects-thread-show-more"
                                className="mx-auto block rounded-md px-2 py-1 text-[12.5px] text-[#1e1e1e] hover:bg-[#ececec] dark:text-[#e0e0e0] dark:hover:bg-[#2a2d2e]">
                                {expanded.has(group.label) ? 'Show less' : 'Show more'}
                            </button>
                        )}
                    </div>
                ))}
            </div>
            {selecting && (
                <div role="toolbar" aria-label="Selected threads" data-testid="projects-thread-bulk-bar"
                    className="absolute bottom-3 left-1/2 z-10 flex -translate-x-1/2 items-center gap-1 rounded-xl bg-[#1e1e1e] px-2 py-1.5 text-[12.5px] text-white shadow-lg dark:bg-[#3a3a3a]">
                    <span className="px-1.5 text-[#c8c8c8]" data-testid="projects-thread-bulk-count">{selection.length} selected</span>
                    {actions.onMark && (
                        <button type="button" disabled={resolvable.length === 0} data-testid="projects-thread-bulk-resolve"
                            onClick={() => { resolvable.forEach(i => actions.onMark!(i.id, true)); clearSelection(); }}
                            className="rounded-md px-2 py-0.5 hover:bg-white/15 disabled:opacity-40">Resolve</button>
                    )}
                    {actions.onArchive && (
                        <button type="button" disabled={archivable.length === 0} data-testid="projects-thread-bulk-archive"
                            onClick={() => { actions.onArchive!(archivable.map(i => i.id)); clearSelection(); }}
                            className="rounded-md px-2 py-0.5 hover:bg-white/15 disabled:opacity-40">Archive</button>
                    )}
                    <button type="button" onClick={clearSelection} aria-label="Clear selection" data-testid="projects-thread-bulk-clear"
                        className="rounded-md px-1.5 py-0.5 hover:bg-white/15">✕</button>
                </div>
            )}
        </div>
    );
}

const ARTIFACT_ICON = <svg aria-hidden="true" width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4"><rect x="5" y="2" width="8.5" height="10" rx="1.5" /><path d="M3 5v8a1.5 1.5 0 0 0 1.5 1.5H10" /></svg>;

/** A row's outputs under its status line: its PRs with CI state, and a chip that lists its artifacts. */
function ThreadRowOutputs({ item, onOpenArtifact }: { item: ThreadItem; onOpenArtifact?: (id: string, title: string) => void }) {
    const prs = [
        ...(item.pullRequests ?? []).map(pr => ({ key: pr.url, ref: { url: pr.url, name: pr.name, state: pr.state } })),
        ...(item.boundPrs ?? []).map(pr => ({ key: `${pr.workspaceId}#${pr.number}`, ref: pr })),
    ];
    const artifacts = onOpenArtifact ? item.artifacts ?? [] : [];
    if (prs.length === 0 && artifacts.length === 0) return null;
    return (
        <div className="-mt-1 flex flex-col gap-1 pb-2 pr-2" data-testid="projects-thread-outputs">
            {prs.length > 0 && (
                <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-0.5">
                    {prs.map(pr => <ThreadPrChip key={pr.key} pr={pr.ref} />)}
                </div>
            )}
            {artifacts.length > 0 && (
                <div className="relative h-5 w-fit">
                    <RowMenuButton items={artifacts.map(a => ({ id: a.id, label: a.title || 'Untitled' }))} name={`${item.title} artifacts`}
                        onSelect={id => onOpenArtifact!(id, artifacts.find(a => a.id === id)?.title || 'Untitled')}
                        buttonTestId="projects-thread-artifacts" menuTestId="projects-thread-artifacts-menu" itemTestIdPrefix="projects-thread-artifact-"
                        trigger={{
                            label: artifacts.length === 1 ? '1 artifact' : `${artifacts.length} artifacts`,
                            className: 'inline-flex h-5 items-center gap-1 rounded-full border border-[#e0e0e0] px-1.5 text-[11px] text-[#616161] hover:bg-[#ececec] dark:border-[#3c3c3c] dark:text-[#a0a0a0] dark:hover:bg-[#2a2d2e]',
                            content: <>{ARTIFACT_ICON}{artifacts.length}</>,
                        }} />
                </div>
            )}
        </div>
    );
}

/** An opened thread's outputs bar: its PRs with CI state, then one pill per artifact. Nothing when it has none. */
export function ThreadOutputsBar({ item, onOpenArtifact }: { item: ThreadItem; onOpenArtifact?: (id: string, title: string) => void }) {
    const prs = [
        ...(item.pullRequests ?? []).map(pr => ({ key: pr.url, ref: { url: pr.url, name: pr.name } })),
        ...(item.boundPrs ?? []).map(pr => ({ key: `${pr.workspaceId}#${pr.number}`, ref: pr })),
    ];
    const artifacts = onOpenArtifact ? item.artifacts ?? [] : [];
    if (prs.length === 0 && artifacts.length === 0) return null;
    return (
        <div role="list" aria-label="Outputs" data-testid="projects-thread-outputs-bar" className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 py-0.5">
            {prs.map(pr => <span role="listitem" key={pr.key} className="min-w-0"><ThreadPrChip pr={pr.ref} /></span>)}
            {artifacts.map(a => (
                <span role="listitem" key={a.id} className="min-w-0">
                    <button type="button" onClick={() => onOpenArtifact!(a.id, a.title || 'Untitled')} data-testid="projects-thread-outputs-artifact" title={a.title || 'Untitled'}
                        className="inline-flex max-w-[200px] items-center gap-1 rounded-full border border-[#e0e0e0] px-2 py-0.5 text-[11.5px] text-[#1e1e1e] hover:bg-[#ececec] dark:border-[#3c3c3c] dark:text-[#e0e0e0] dark:hover:bg-[#2a2d2e]">
                        {ARTIFACT_ICON}<span className="truncate">{a.title || 'Untitled'}</span>
                    </button>
                </span>
            ))}
        </div>
    );
}
