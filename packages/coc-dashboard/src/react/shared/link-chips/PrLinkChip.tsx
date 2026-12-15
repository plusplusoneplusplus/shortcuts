/**
 * A standalone pull request chip: the PR's state icon (open / draft / merged /
 * closed) and `repo #12`, as a link. Used outside rendered markdown, such as a
 * sandbox chat's action row. The state is looked up through a registered
 * workspace whose remote is the PR's repo; with none, the chip shows a neutral icon.
 */
import { useReposOptional } from '../../contexts/ReposContext';
import { prChipCardInfo } from './LinkChips';
import { HoverCard, PR_STATE_COLORS, PrStateIcon } from './PrHoverCard';
import { LivePrCardContent } from './LivePrCard';
import { findWorkspaceForPr, loadPrChip, prChipKey, useLinkChip, type PrChipData } from './linkChipData';
import { PR_CHIP_STATE_LABELS, parsePrLinkHref, prShortLabel } from './linkChipModel';
import type { RepoData } from '../../repos/repoGrouping';

export function PrLinkChip({ url, name, testId }: { url: string; name: string; testId?: string }) {
    const repos = useReposOptional()?.repos ?? [];
    const ref = parsePrLinkHref(url);
    const repo = ref ? findWorkspaceForPr(ref, repos) : null;
    const entry = useLinkChip<PrChipData>(ref && repo ? prChipKey(ref) : null, () => loadPrChip(ref!, repo as RepoData));
    const state = entry.status === 'ready' ? entry.value.state : null;
    const label = ref ? prShortLabel(ref) : `${name} PR`;
    const ariaLabel = entry.status === 'ready'
        ? `${entry.value.pr.title} · ${PR_CHIP_STATE_LABELS[entry.value.state]}`
        : `Open ${label}`;
    const link = (
        <a href={url} target="_blank" rel="noreferrer" aria-label={ariaLabel} data-testid={testId} data-state={state ?? ''}
            data-hover-card={ref ? '' : undefined}
            className="inline-flex max-w-[180px] flex-none items-center gap-1 rounded-full border border-[#e0e0e0] px-2 py-0.5 text-[12px] text-[#1e1e1e] no-underline hover:border-[#a0a0a0] hover:bg-[#f5f5f5] dark:border-[#3c3c3c] dark:text-[#cccccc] dark:hover:border-[#5a5a5a] dark:hover:bg-[#2a2a2a]">
            <span className={`flex-none ${state ? PR_STATE_COLORS[state] : 'text-[#6e7781] dark:text-[#8b949e]'}`}><PrStateIcon state={state} /></span>
            <span className="truncate">{label}</span>
        </a>
    );
    // With a parsed PR, hovering shows the full card; otherwise the link stands alone.
    return ref
        ? <HoverCard className="inline-flex flex-none" card={() => (
            <LivePrCardContent info={prChipCardInfo(ref, repo ? entry : null)} repo={repo} number={ref.number}
                merge={entry.status === 'ready' ? entry.value.merge : undefined} />
        )}>{link}</HoverCard>
        : link;
}
