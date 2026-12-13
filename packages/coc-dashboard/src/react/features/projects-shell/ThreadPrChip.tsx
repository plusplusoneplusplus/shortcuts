/**
 * A pull request on a thread row, like the Claude app's: the PR's state icon,
 * `#12`, and its live CI state ("Checks passing", "2 failing", "Checks
 * running"). Detail and checks load through a registered workspace whose
 * remote is the PR's repo, cached page-wide by the link chip cache; with no
 * such workspace the chip is a plain link with a neutral icon.
 */
import { useEffect, useState } from 'react';
import type { PullRequestCheck } from '@plusplusoneplusplus/coc-client';
import { useReposOptional } from '../../contexts/ReposContext';
import { getCocClientForWorkspace } from '../../repos/cloneRegistry';
import { getWorkspaceSelectionId } from '../../repos/cloneIdentity';
import { resolveRepoOriginScope } from '../../repos/originScope';
import type { RepoData } from '../../repos/repoGrouping';
import { mapPrDetailToCardPr } from '../chat/conversation/usePrChatStatusItems';
import { buildCheckRowsFromChecks } from '../pull-requests/pr-derived-data';
import { summarizeCheckRows, type CheckStatusSummary } from '../pull-requests/PrChecksSummary';
import { PR_STATE_COLORS, PrStateIcon } from '../../shared/link-chips/LinkChips';
import { findWorkspaceForPr, loadLinkChip, useLinkChip } from '../../shared/link-chips/linkChipData';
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
}

export type CiTone = 'fail' | 'running' | 'pass';

/** One line of CI state for a row, or null when the PR has no checks. Failures win, then running. */
export function ciLabel(checks: CheckStatusSummary | null): { text: string; tone: CiTone } | null {
    if (!checks || checks.total === 0) return null;
    if (checks.failing > 0) return { text: checks.failing === 1 ? '1 check failing' : `${checks.failing} checks failing`, tone: 'fail' };
    if (checks.pending > 0) return { text: 'Checks running', tone: 'running' };
    if (checks.passing > 0) return { text: 'Checks passing', tone: 'pass' };
    return null;
}

const CI_TONE: Record<CiTone, string> = {
    fail: 'text-[#cf222e] dark:text-[#f85149]',
    running: 'text-[#9a6700] dark:text-[#d29922]',
    pass: 'text-[#1a7f37] dark:text-[#3fb950]',
};

export async function loadThreadPr(repo: RepoData, number: string): Promise<ThreadPrData> {
    const { originId, workspaceId } = resolveRepoOriginScope(repo);
    const prs = getCocClientForWorkspace(getWorkspaceSelectionId(repo.workspace)).pullRequests;
    const [detail, checks] = await Promise.all([
        prs.getForOrigin(originId, number, { workspaceId }),
        prs.getChecksForOrigin(originId, number, { workspaceId }).catch(() => null),
    ]);
    const pr = mapPrDetailToCardPr(detail);
    const state = prChipState(pr?.status);
    if (!pr || !state) throw new Error('Pull request details unavailable');
    const rows = checks ? buildCheckRowsFromChecks((checks.checks ?? []) as PullRequestCheck[]) : null;
    return { title: pr.title, state, url: pr.url, checks: rows ? summarizeCheckRows(rows) : null };
}

/** Counts minutes since mount. */
function useMinuteTick(): number {
    const [tick, setTick] = useState(0);
    useEffect(() => {
        const id = window.setInterval(() => setTick(t => t + 1), 60_000);
        return () => window.clearInterval(id);
    }, []);
    return tick;
}

export function ThreadPrChip({ pr }: { pr: ThreadPrRef }) {
    const repos = useReposOptional()?.repos ?? [];
    const ref = pr.url ? parsePrLinkHref(pr.url) : null;
    const number = pr.number ?? (ref ? String(ref.number) : undefined);
    const repo = pr.workspaceId
        ? repos.find(r => r?.workspace?.id === pr.workspaceId) ?? null
        : ref ? findWorkspaceForPr(ref, repos) : null;
    const tick = useMinuteTick();
    const key = repo && number ? `thread-pr:${resolveRepoOriginScope(repo).originId}:${number}` : null;
    const load = () => loadThreadPr(repo as RepoData, number as string);
    const entry = useLinkChip<ThreadPrData>(key, load);
    // Each minute, refresh a stale entry so CI state stays live while the list is open.
    useEffect(() => { if (key && tick > 0) loadLinkChip(key, load); }, [key, tick]);
    const data = entry.status === 'ready' ? entry.value : null;
    const state = data?.state ?? pr.state ?? null;
    const href = data?.url ?? pr.url;
    // CI matters only while the PR is open.
    const ci = data && (data.state === 'open' || data.state === 'draft') ? ciLabel(data.checks) : null;
    const label = number ? `#${number}` : `${pr.name ?? ''} PR`.trim();
    const title = data
        ? `${data.title} · ${PR_CHIP_STATE_LABELS[data.state]}${ci ? ` · ${ci.text}` : ''}`
        : `${pr.name ? `${pr.name} ${label}` : label}${state ? ` · ${PR_CHIP_STATE_LABELS[state]}` : ''}`;
    const body = (
        <>
            <span className={`flex-none ${state ? PR_STATE_COLORS[state] : 'text-[#6e7781] dark:text-[#8b949e]'}`}><PrStateIcon state={state} /></span>
            <span className="flex-none">{label}</span>
            {ci && <span aria-hidden="true" className="flex-none text-[#8a8a8a]">—</span>}
            {ci && <span data-testid="projects-thread-pr-ci" data-tone={ci.tone} className={`truncate ${CI_TONE[ci.tone]}`}>{ci.text}</span>}
        </>
    );
    const className = 'inline-flex min-w-0 max-w-full items-center gap-1 text-[11.5px] text-[#616161] no-underline hover:underline dark:text-[#a0a0a0]';
    return href
        ? <a href={href} target="_blank" rel="noreferrer" title={title} data-testid="projects-thread-pr" data-state={state ?? ''} className={className}
            onClick={event => event.stopPropagation()}>{body}</a>
        : <span title={title} data-testid="projects-thread-pr" data-state={state ?? ''} className={className}>{body}</span>;
}
