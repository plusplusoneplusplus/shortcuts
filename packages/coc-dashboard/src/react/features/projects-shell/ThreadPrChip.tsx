/**
 * A pull request on a thread row, like the Claude app's: the PR's state icon,
 * `#12`, a state pill (Open / Draft / Merged / Closed) and its live CI state
 * ("Checks passing", "2 failing", "Checks running"). The pill shows the PR's
 * current state even when the row's last message is old ("PR is still open").
 * Detail and checks load through a registered workspace whose remote is the
 * PR's repo, cached page-wide by the link chip cache; with no such workspace,
 * or while loading or after a failed read, the pill shows the sandbox host's
 * last reported state outlined, or "Checking…" / "Unknown" when there is none.
 */
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { PullRequestCheck } from '@plusplusoneplusplus/coc-shared/coc';
import { useReposOptional } from '../../contexts/ReposContext';
import { getCocClientForWorkspace } from '../../repos/cloneRegistry';
import { prReads } from '../../api/pullRequests';
import { getWorkspaceSelectionId } from '../../repos/cloneIdentity';
import { resolveRepoOriginScope } from '../../repos/originScope';
import type { RepoData } from '../../repos/repoGrouping';
import { mapPrDetailToCardPr } from '../chat/conversation/usePrChatStatusItems';
import { buildCheckRowsFromChecks } from '../pull-requests/pr-derived-data';
import { summarizeCheckRows, type CheckStatusSummary } from '../pull-requests/PrChecksSummary';
import { CI_TONE, HoverCard, PR_BADGE_COLORS, PR_STATE_COLORS, PrStateIcon, type CiTone, type PrCardInfo } from '../../shared/link-chips/PrHoverCard';
import { LivePrCardContent } from '../../shared/link-chips/LivePrCard';
import { ciLabel, prMergeInfo, type PrMergeInfo } from '../../shared/link-chips/prStatusModel';
import { findWorkspaceForPr, loadLinkChip, readLinkChip, useLinkChip, useLinkChipsVersion, type LinkChipEntry } from '../../shared/link-chips/linkChipData';
import { PR_CHIP_STATE_LABELS, parsePrLinkHref, prChipState, type PrChipState } from '../../shared/link-chips/linkChipModel';

/** A PR shown on a row: by URL (sandbox threads), or by workspace and number (a local chat's bound PR). */
export interface ThreadPrRef {
    url?: string;
    name?: string;
    workspaceId?: string;
    number?: string;
    /** Last known state (a sandbox PR's stored state), shown until live detail loads or when it can't. */
    state?: PrChipState;
}

export interface ThreadPrData {
    title: string;
    state: PrChipState;
    url?: string;
    checks: CheckStatusSummary | null;
    additions?: number;
    deletions?: number;
    changedFiles?: number;
    author?: { name: string; avatarUrl?: string };
    createdAt?: string;
    /** Mergeability and auto-merge / auto-complete, from the detail. */
    merge?: PrMergeInfo;
}

export type { CiTone };

export { ciLabel };

export async function loadThreadPr(repo: RepoData, number: string): Promise<ThreadPrData> {
    const { originId, workspaceId } = resolveRepoOriginScope(repo);
    const client = getCocClientForWorkspace(getWorkspaceSelectionId(repo.workspace));
    const prs = prReads(client);
    const [detail, checks] = await Promise.all([
        prs.getForOrigin(originId, number, { workspaceId }),
        prReads(client).getChecksForOrigin(originId, number, { workspaceId }).catch(() => null),
    ]);
    const pr = mapPrDetailToCardPr(detail);
    const state = prChipState(pr?.status);
    if (!pr || !state) throw new Error('Pull request details unavailable');
    const authorName = pr.author?.displayName;
    const createdAt = (detail as { createdAt?: unknown } | null)?.createdAt;
    const rows = checks ? buildCheckRowsFromChecks((checks.checks ?? []) as PullRequestCheck[]) : null;
    return {
        title: pr.title, state, url: pr.url, checks: rows ? summarizeCheckRows(rows) : null,
        merge: prMergeInfo(detail, pr.url ? parsePrLinkHref(pr.url)?.provider : undefined),
        ...(pr.diffStats ? { additions: pr.diffStats.additions, deletions: pr.diffStats.deletions, changedFiles: pr.diffStats.changedFiles } : {}),
        ...(authorName ? { author: { name: authorName, ...(pr.author?.avatarUrl ? { avatarUrl: pr.author.avatarUrl } : {}) } } : {}),
        ...(typeof createdAt === 'string' ? { createdAt } : {}),
    };
}

/** Counts minutes since mount; a hidden page does not count, and counts once when shown again. */
function useMinuteTick(): number {
    const [tick, setTick] = useState(0);
    useEffect(() => {
        const bump = () => { if (!document.hidden) setTick(t => t + 1); };
        const id = window.setInterval(bump, 60_000);
        document.addEventListener('visibilitychange', bump);
        return () => { window.clearInterval(id); document.removeEventListener('visibilitychange', bump); };
    }, []);
    return tick;
}

/** Where a row PR's live detail comes from: its cache key (null with no matching workspace) and loader. */
export function threadPrSource(pr: ThreadPrRef, repos: readonly RepoData[]): { key: string | null; number?: string; repo: RepoData | null; load: () => Promise<ThreadPrData> } {
    const ref = pr.url ? parsePrLinkHref(pr.url) : null;
    const number = pr.number ?? (ref ? String(ref.number) : undefined);
    const repo = pr.workspaceId
        ? repos.find(r => r?.workspace?.id === pr.workspaceId) ?? null
        : ref ? findWorkspaceForPr(ref, repos) : null;
    const key = repo && number ? `thread-pr:${resolveRepoOriginScope(repo).originId}:${number}` : null;
    return { key, ...(number ? { number } : {}), repo, load: () => loadThreadPr(repo as RepoData, number as string) };
}

/**
 * Where the state a row PR shows comes from: `live` (read from GitHub / Azure
 * DevOps by this dashboard), `stored` (the sandbox host's last report, while
 * the live read is loading, failed, or has no registered workspace),
 * `checking` (loading, nothing stored) or `unknown` (nothing to show).
 */
export type ThreadPrStateSource = 'live' | 'stored' | 'checking' | 'unknown';

export interface ThreadPrStatus {
    state: PrChipState | null;
    source: ThreadPrStateSource;
    /** The state pill's text. */
    label: string;
    /** Why the state is not live, for the tooltip; absent when live. */
    note?: string;
}

/** The state a row PR shows, from its live entry (null: no registered workspace for its repo) and stored state. */
export function threadPrStatus(entry: LinkChipEntry<ThreadPrData> | null, stored?: PrChipState): ThreadPrStatus {
    if (entry?.status === 'ready') return { state: entry.value.state, source: 'live', label: PR_CHIP_STATE_LABELS[entry.value.state] };
    const loading = entry?.status === 'loading';
    if (stored) {
        return {
            state: stored, source: 'stored', label: PR_CHIP_STATE_LABELS[stored],
            note: loading ? 'last reported, checking live status' : 'last reported, live status unavailable',
        };
    }
    if (loading) return { state: null, source: 'checking', label: 'Checking…', note: 'checking live status' };
    return { state: null, source: 'unknown', label: 'Unknown', note: 'live status unavailable' };
}

const UNSETTLED_PILL = 'border border-dashed border-[#c0c0c0] text-[#8a8a8a] dark:border-[#5a5a5a]';

function statusPillClass(status: ThreadPrStatus): string {
    if (!status.state) return UNSETTLED_PILL;
    // A stored state is outlined, not filled, so it never reads as freshly checked.
    return status.source === 'live'
        ? `${PR_BADGE_COLORS[status.state]} ${PR_STATE_COLORS[status.state]}`
        : `border border-dashed border-current ${PR_STATE_COLORS[status.state]}`;
}

/** The hover card for a row PR: live detail when loaded, else what the row knows. */
export function threadPrCardInfo(pr: ThreadPrRef, entry: LinkChipEntry<ThreadPrData> | null, status: ThreadPrStatus, number?: string): PrCardInfo {
    const data = entry?.status === 'ready' ? entry.value : null;
    const repo = prRepoLabel(data?.url ?? pr.url, pr.name);
    const repoLabel = `${repo}${number ? ` #${number}` : ''}`.trim() || 'Pull request';
    if (!data) {
        return {
            repoLabel,
            ...(status.state ? { state: status.state, stateNote: status.note } : {}),
            message: entry?.status === 'loading' ? 'Loading details…'
                : entry ? 'Details unavailable right now.'
                    : "This repository isn't added to CoC, so live details aren't shown.",
        };
    }
    const open = data.state === 'open' || data.state === 'draft';
    return {
        repoLabel, title: data.title, state: data.state,
        ...(data.author ? { author: data.author } : {}),
        ...(data.createdAt ? { createdAt: data.createdAt } : {}),
        ...(data.additions !== undefined ? { additions: data.additions } : {}),
        ...(data.deletions !== undefined ? { deletions: data.deletions } : {}),
        ...(data.changedFiles !== undefined ? { changedFiles: data.changedFiles } : {}),
        ci: open ? ciLabel(data.checks) : null,
    };
}

export function ThreadPrChip({ pr }: { pr: ThreadPrRef }) {
    const repos = useReposOptional()?.repos ?? [];
    const { key, number, repo, load } = threadPrSource(pr, repos);
    const tick = useMinuteTick();
    const entry = useLinkChip<ThreadPrData>(key, load);
    // Each minute, refresh a stale entry so state and CI stay live while the list is open.
    useEffect(() => { if (key && tick > 0) loadLinkChip(key, load); }, [key, tick]);
    const data = entry.status === 'ready' ? entry.value : null;
    const status = threadPrStatus(key ? entry : null, pr.state);
    const state = status.state;
    const href = data?.url ?? pr.url;
    // CI matters only while the PR is open.
    const ci = data && (data.state === 'open' || data.state === 'draft') ? ciLabel(data.checks) : null;
    const label = number ? `#${number}` : `${pr.name ?? ''} PR`.trim();
    const ariaLabel = data
        ? `${data.title} · ${status.label}${ci ? ` · ${ci.text}` : ''}`
        : `${pr.name ? `${pr.name} ${label}` : label} · ${status.label}${status.note ? ` (${status.note})` : ''}`;
    const body = (
        <>
            <span className={`flex-none ${state ? PR_STATE_COLORS[state] : 'text-[#6e7781] dark:text-[#8b949e]'}`}><PrStateIcon state={state} /></span>
            <span className="flex-none">{label}</span>
            <span data-testid="projects-thread-pr-state" data-source={status.source}
                className={`flex-none rounded-full px-1.5 text-[10.5px] font-medium leading-4 ${statusPillClass(status)}`}>{status.label}</span>
            {ci && <span aria-hidden="true" className="flex-none text-[#8a8a8a]">—</span>}
            {ci && <span data-testid="projects-thread-pr-ci" data-tone={ci.tone} className={`truncate ${CI_TONE[ci.tone]}`}>{ci.text}</span>}
        </>
    );
    const className = 'inline-flex min-w-0 max-w-full items-center gap-1 text-[11.5px] text-[#616161] no-underline hover:underline dark:text-[#a0a0a0]';
    const chip = href
        ? <a href={href} target="_blank" rel="noreferrer" aria-label={ariaLabel} data-testid="projects-thread-pr" data-state={state ?? ''} className={className}
            onClick={event => event.stopPropagation()}>{body}</a>
        : <span aria-label={ariaLabel} tabIndex={0} data-testid="projects-thread-pr" data-state={state ?? ''} className={className}>{body}</span>;
    return (
        <HoverCard card={() => (
            <LivePrCardContent info={threadPrCardInfo(pr, key ? entry : null, status, number)} repo={key ? repo : null} number={number} merge={data?.merge} />
        )}>{chip}</HoverCard>
    );
}

// ── Several merged PRs ───────────────────────────────────────────────────────

export interface ThreadPrEntry {
    key: string;
    ref: ThreadPrRef;
    /** Live detail, once loaded. */
    data: ThreadPrData | null;
}

/** Live state first, else the stored one. */
export function threadPrState(entry: ThreadPrEntry): PrChipState | undefined {
    return entry.data?.state ?? entry.ref.state;
}

/**
 * Splits a row's PRs like the Claude app: with two or more merged, those fold
 * into one "N merged" chip and the rest keep their own chips; otherwise every
 * PR keeps its chip.
 */
export function splitMergedPrs(entries: readonly ThreadPrEntry[]): { chips: ThreadPrEntry[]; merged: ThreadPrEntry[] } {
    const merged = entries.filter(e => threadPrState(e) === 'merged');
    if (merged.length < 2) return { chips: [...entries], merged: [] };
    return { chips: entries.filter(e => threadPrState(e) !== 'merged'), merged };
}

/** `owner/repo` (GitHub) or `project/repo` (Azure DevOps) from a PR URL. */
export function prRepoLabel(url: string | undefined, fallback?: string): string {
    const ref = url ? parsePrLinkHref(url) : null;
    if (!ref) return fallback ?? '';
    return `${ref.owner ?? ref.project ?? ref.organization ?? ''}/${ref.repo}`.replace(/^\//, '');
}

/** A row's PR chips, with merged PRs folded into one chip when there are several. */
export function ThreadPrList({ prs }: { prs: Array<{ key: string; ref: ThreadPrRef }> }) {
    const repos = useReposOptional()?.repos ?? [];
    useLinkChipsVersion();
    const sources = prs.map(pr => ({ ...pr, source: threadPrSource(pr.ref, repos) }));
    const keys = sources.map(s => s.source.key ?? '').join('\n');
    useEffect(() => {
        for (const s of sources) if (s.source.key) loadLinkChip(s.source.key, s.source.load);
        // `sources` is derived from `keys`; reloading on its identity would refetch every render.
    }, [keys]);
    const entries: ThreadPrEntry[] = sources.map(s => {
        const entry = s.source.key ? readLinkChip<ThreadPrData>(s.source.key) : null;
        return { key: s.key, ref: s.ref, data: entry?.status === 'ready' ? entry.value : null };
    });
    const { chips, merged } = splitMergedPrs(entries);
    return (
        <>
            {chips.map(e => <ThreadPrChip key={e.key} pr={e.ref} />)}
            {merged.length > 0 && <MergedPrsChip entries={merged} />}
        </>
    );
}

const POPOVER_WIDTH = 360;

function MergedPrsChip({ entries }: { entries: ThreadPrEntry[] }) {
    const [pos, setPos] = useState<{ top: number; left: number } | null>(null);
    const buttonRef = useRef<HTMLButtonElement>(null);
    const panelRef = useRef<HTMLDivElement>(null);
    const open = pos !== null;
    const toggle = (event: React.MouseEvent) => {
        event.stopPropagation();
        if (open) { setPos(null); return; }
        const rect = buttonRef.current?.getBoundingClientRect();
        if (!rect) return;
        setPos({ top: rect.bottom + 4, left: Math.max(8, Math.min(rect.left, window.innerWidth - POPOVER_WIDTH - 8)) });
    };
    // Flip above the chip when the list would run off the bottom.
    useLayoutEffect(() => {
        if (!open || !panelRef.current || !buttonRef.current) return;
        const height = panelRef.current.offsetHeight;
        const rect = buttonRef.current.getBoundingClientRect();
        if (rect.bottom + 4 + height > window.innerHeight - 8) setPos(p => (p ? { ...p, top: Math.max(8, rect.top - 4 - height) } : p));
    }, [open]);
    useEffect(() => {
        if (!open) return;
        const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') { e.preventDefault(); setPos(null); buttonRef.current?.focus(); } };
        const onDown = (e: MouseEvent) => {
            const target = e.target as Node;
            if (!panelRef.current?.contains(target) && !buttonRef.current?.contains(target)) setPos(null);
        };
        const onResize = () => setPos(null);
        document.addEventListener('keydown', onKey);
        document.addEventListener('mousedown', onDown);
        window.addEventListener('resize', onResize);
        return () => {
            document.removeEventListener('keydown', onKey);
            document.removeEventListener('mousedown', onDown);
            window.removeEventListener('resize', onResize);
        };
    }, [open]);
    return (
        <>
            <button ref={buttonRef} type="button" onClick={toggle} aria-haspopup="dialog" aria-expanded={open} data-testid="projects-thread-merged-prs"
                title={`${entries.length} merged pull requests`}
                className="inline-flex items-center gap-1 text-[11.5px] text-[#616161] underline-offset-2 hover:underline dark:text-[#a0a0a0]">
                <span className={PR_STATE_COLORS.merged}><PrStateIcon state="merged" /></span>
                <span className="underline">{entries.length} merged</span>
            </button>
            {open && (
                <div ref={panelRef} role="dialog" aria-label="Merged pull requests" data-testid="projects-thread-merged-prs-list"
                    style={{ position: 'fixed', top: pos.top, left: pos.left, width: POPOVER_WIDTH }}
                    className="z-[1002] max-h-[60vh] overflow-y-auto rounded-[10px] border border-[#d0d0d0] bg-white p-1 shadow-xl dark:border-[#3c3c3c] dark:bg-[#252526]">
                    {entries.map(e => <MergedPrRow key={e.key} entry={e} />)}
                </div>
            )}
        </>
    );
}

function MergedPrRow({ entry }: { entry: ThreadPrEntry }) {
    const { ref, data } = entry;
    const href = data?.url ?? ref.url;
    const number = ref.number ?? (ref.url ? String(parsePrLinkHref(ref.url)?.number ?? '') : '');
    const title = data?.title ?? (number ? `#${number}` : 'Pull request');
    const repo = prRepoLabel(href, ref.name);
    const body = (
        <>
            <span className="block truncate text-[13px] text-[#1e1e1e] dark:text-[#e0e0e0]">{title}</span>
            <span className="mt-0.5 flex min-w-0 items-center gap-1.5 text-[12px] text-[#8a8a8a]">
                <span className={`inline-flex flex-none items-center gap-1 ${PR_STATE_COLORS.merged}`}><PrStateIcon state="merged" />{PR_CHIP_STATE_LABELS.merged}</span>
                {repo && <><span aria-hidden="true">·</span><span className="min-w-0 truncate">{repo}</span></>}
                {number && <span className="flex-none">#{number}</span>}
                {data?.additions !== undefined && <span className="flex-none text-[#1a7f37] dark:text-[#3fb950]">+{data.additions.toLocaleString()}</span>}
                {data?.deletions !== undefined && <span className="flex-none text-[#cf222e] dark:text-[#f85149]">−{data.deletions.toLocaleString()}</span>}
            </span>
        </>
    );
    const className = 'block rounded-md px-2.5 py-1.5 no-underline hover:bg-[#e8e8e8] dark:hover:bg-[#37373d]';
    return href
        ? <a href={href} target="_blank" rel="noreferrer" data-testid="projects-thread-merged-pr" className={className} onClick={event => event.stopPropagation()}>{body}</a>
        : <div data-testid="projects-thread-merged-pr" className={className}>{body}</div>;
}
