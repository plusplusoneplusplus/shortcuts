/**
 * A standalone pull request chip: the PR's state icon (open / draft / merged /
 * closed) and `repo #12`, as a link. Used outside rendered markdown, such as a
 * sandbox chat's action row. The state is looked up through a registered
 * workspace whose remote is the PR's repo; with none, the chip shows a neutral icon.
 */
import type { MouseEvent as ReactMouseEvent } from 'react';
import { useReposOptional } from '../../contexts/ReposContext';
import { prChipCardInfo } from './LinkChips';
import { HoverCard, PR_STATE_COLORS, PrStateIcon } from './PrHoverCard';
import { LivePrCardContent } from './LivePrCard';
import { findWorkspaceForPr, loadPrChip, prChipKey, useLinkChip, type PrChipData } from './linkChipData';
import { PR_CHIP_STATE_LABELS, parsePrLinkHref, prShortLabel } from './linkChipModel';
import type { RepoData } from '../../repos/repoGrouping';
import { useUnifiedPanelHost } from '../../features/repo-detail/unified-right-panel/unifiedPanelHost';
import { panelBrowserLinkFromClick, requestPanelBrowserTab } from '../file-path/browser-bridge';
import { PrAutoFixRow, prAutoFixLine, prAutoFixState, usePrAutoFix, type PrAutoFixOwner } from './PrAutoFix';

const AUTO_FIX_ICON_TONE = {
    on: 'text-[#1a7f37] dark:text-[#3fb950]',
    fixing: 'text-[#9a6700] dark:text-[#d29922] animate-pulse',
    'gave-up': 'text-[#cf222e] dark:text-[#f85149]',
    paused: 'text-[#8a8a8a]',
    off: '',
} as const;

/** A small lightning bolt: auto-fix is on for this PR, colored by its state. */
function AutoFixIcon({ className }: { className: string }) {
    return (
        <svg aria-hidden="true" viewBox="0 0 16 16" width="11" height="11" fill="currentColor" className={`flex-none ${className}`}>
            <path d="M9.5 1 3 9h4l-1 6 6.5-8h-4z" />
        </svg>
    );
}

export function PrLinkChip({ url, name, testId, autoFix }: {
    url: string;
    name: string;
    testId?: string;
    /** The thread that owns the PR: shows its auto-fix state on the chip and a toggle on the card. */
    autoFix?: PrAutoFixOwner;
}) {
    const repos = useReposOptional()?.repos ?? [];
    const ref = parsePrLinkHref(url);
    const repo = ref ? findWorkspaceForPr(ref, repos) : null;
    const entry = useLinkChip<PrChipData>(ref && repo ? prChipKey(ref) : null, () => loadPrChip(ref!, repo as RepoData));
    const fix = usePrAutoFix(ref ? autoFix : undefined, url);
    const fixState = prAutoFixState(fix.watch);
    const state = entry.status === 'ready' ? entry.value.state : null;
    const label = ref ? prShortLabel(ref) : `${name} PR`;
    // Beside a right panel (desktop), the PR opens there as a browser tab, like a chat link.
    const panelHost = useUnifiedPanelHost();
    const openInPanel = (event: ReactMouseEvent<HTMLAnchorElement>) => {
        if (panelHost && panelBrowserLinkFromClick(event.nativeEvent) && requestPanelBrowserTab(url)) event.preventDefault();
    };
    const ariaLabel = entry.status === 'ready'
        ? `${entry.value.pr.title} · ${PR_CHIP_STATE_LABELS[entry.value.state]}`
        : `Open ${label}`;
    const link = (
        <a href={url} target="_blank" rel="noreferrer" onClick={openInPanel} aria-label={ariaLabel} data-testid={testId} data-state={state ?? ''}
            data-hover-card={ref ? '' : undefined}
            className="inline-flex max-w-[180px] flex-none items-center gap-1 rounded-full border border-[#e0e0e0] px-2 py-0.5 text-[12px] text-[#1e1e1e] no-underline hover:border-[#a0a0a0] hover:bg-[#f5f5f5] dark:border-[#3c3c3c] dark:text-[#cccccc] dark:hover:border-[#5a5a5a] dark:hover:bg-[#2a2a2a]">
            <span className={`flex-none ${state ? PR_STATE_COLORS[state] : 'text-[#6e7781] dark:text-[#8b949e]'}`}><PrStateIcon state={state} /></span>
            <span className="truncate">{label}</span>
            {autoFix && fixState !== 'off' && (
                <span title={prAutoFixLine(fix.watch).text} data-testid="pr-chip-autofix" data-state={fixState} className="inline-flex flex-none">
                    <AutoFixIcon className={AUTO_FIX_ICON_TONE[fixState]} />
                </span>
            )}
        </a>
    );
    // With a parsed PR, hovering shows the full card; otherwise the link stands alone.
    return ref
        ? <HoverCard className="inline-flex flex-none" card={() => (
            <>
                <LivePrCardContent info={prChipCardInfo(ref, repo ? entry : null)} repo={repo} number={ref.number}
                    merge={entry.status === 'ready' ? entry.value.merge : undefined} />
                {autoFix && <PrAutoFixRow autoFix={fix} />}
            </>
        )}>{link}</HoverCard>
        : link;
}
