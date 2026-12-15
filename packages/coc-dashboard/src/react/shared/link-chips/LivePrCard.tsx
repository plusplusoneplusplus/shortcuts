/**
 * A PR hover card that, while the PR is open, also loads its live status
 * (CI checks and reviews) when the card opens, and shows it with the merge
 * line from the detail. Used by every PR hover card (chat links, thread rows,
 * standalone chips), for GitHub and Azure DevOps alike.
 */
import { PrCardContent, type PrCardInfo } from './PrHoverCard';
import { loadPrLiveStatus, prLiveStatusKey, useLinkChip, type PrLiveStatus } from './linkChipData';
import { ciLabel, mergeLine, reviewLine, type PrMergeInfo } from './prStatusModel';
import type { RepoData } from '../../repos/repoGrouping';

/** `info` plus the live status lines; CI already on `info` (a row's own read) is kept. */
export function withLiveStatus(info: PrCardInfo, live: PrLiveStatus | null, merge: PrMergeInfo | undefined): PrCardInfo {
    const open = info.state === 'open' || info.state === 'draft';
    if (!open) {return info;}
    const review = reviewLine(live?.reviewers);
    const mergeStatus = mergeLine(merge);
    const ci = info.ci ?? (live ? ciLabel(live.checks) : null);
    return { ...info, ...(ci ? { ci } : {}), ...(review ? { review } : {}), ...(mergeStatus ? { merge: mergeStatus } : {}) };
}

export function LivePrCardContent({ info, repo, number, merge }: {
    info: PrCardInfo;
    repo: RepoData | null;
    number?: string | number;
    merge?: PrMergeInfo;
}) {
    const open = info.state === 'open' || info.state === 'draft';
    const key = open && repo && number !== undefined && !info.message ? prLiveStatusKey(repo, number) : null;
    const entry = useLinkChip<PrLiveStatus>(key, () => loadPrLiveStatus(repo as RepoData, number as string | number));
    return <PrCardContent info={withLiveStatus(info, entry.status === 'ready' && key ? entry.value : null, merge)} />;
}
