import { useUnifiedPanelHost } from '../../repo-detail/unified-right-panel/unifiedPanelHost';
import { getWorkspaceIdFromSelectionId } from '../../../repos/cloneIdentity';
import { useWorkspaceOwner } from '../../../repos/workspaceOwnerContext';
/**
 * ComposerPrChip — a compact pull-request status row in the thread banner.
 *
 * Per-item UX states (driven by {@link PrStatusCardItem.state}):
 *   - loading: detail fetch in flight → skeleton row
 *   - ready: detail loaded → glyph · #num · title · status · diff · View · ✕
 *   - error: fetch failed → inline error + Retry + View + ✕
 *
 * Read-only beyond the provider "View pull request" link, a per-item Retry, and the ✕ dismiss (which the connected
 * wrapper hides for the session). Reuses {@link prStatusBadge} for the status pill and falls back to {@link
 * buildPrDetailHash} only when the provider URL is unavailable.
 */
import React from 'react';
import { cn } from '../../../ui/cn';
import { useContainerWidth } from '../hooks/useContainerWidth';
import { prStatusBadge, summarizeReviewerApprovals, type PrIdentity } from '../../pull-requests/pr-utils';
import { buildPrDetailHash } from '../../pull-requests/pr-open-utils';
import { summarizeCheckRows } from '../../pull-requests/PrChecksSummary';
import { ComposerPrChecksPopover, type ComposerPrChecksAutoFix } from './ComposerPrChecksPopover';
import { ComposerPrReviewersPopover } from './ComposerPrReviewersPopover';
import { usePrAutoFixTrigger, type UsePrAutoFixTriggerResult } from './usePrAutoFixTrigger';
import { usePrAutoMergeMutation, type UsePrAutoMergeMutationResult } from './usePrAutoMergeMutation';
import type { PrStatusCardItem } from './prStatusItem';
import { usePanelWorkspaceResourceOpener } from '../../repo-detail/unified-right-panel/unifiedPanelWorkspaceResources';
import { tr } from '../../../../i18n';

/** CI auto-fix wiring passed from the connected chip stack. */
export interface ComposerPrChipAutoFixContext {
    /** Owning workspace id (trigger scope + clone routing). */
    workspaceId?: string;
    /** Conversation (process) the fix action targets. */
    processId?: string;
}

export interface ComposerPrChipProps {
    /** The PR row to render (number, fetch state, loaded detail). */
    item: PrStatusCardItem;
    /** Dismiss this chip (the connected wrapper hides it for the session). */
    onDismiss: (key: string) => void;
    /** Retry a failed detail fetch. */
    onRetry?: (key: string) => void;
    /** Force-refresh this PR's status + checks now, bypassing the cache. Omit to hide the button. */
    onRefresh?: (key: string) => void;
    /** A force-refresh is in flight — spins the icon and disables the button. */
    refreshing?: boolean;
    /** CI auto-fix context. Omit to hide the controls + badge. */
    autoFix?: ComposerPrChipAutoFixContext;
}

const ROW_CLASS =
    'composer-pr-row flex min-w-0 flex-nowrap whitespace-nowrap items-center gap-2 px-3 py-1.5 text-xs ' +
    'bg-gh-panel dark:bg-[#161b22] ' +
    'border-b border-gh-line dark:border-line-dark';

function GitGlyph() {
    return (
        <span
            className="composer-pr-decoration shrink-0 inline-flex h-[18px] w-[18px] items-center justify-center rounded-md bg-[#1a7f37] text-white dark:bg-[#238636]"
            aria-hidden="true"
        >
            <svg width="11" height="11" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
                <circle cx="4" cy="4" r="1.6" />
                <circle cx="4" cy="12" r="1.6" />
                <circle cx="12" cy="6" r="1.6" />
                <path d="M4 5.6v4.8M5.6 4h3.2A2 2 0 0111 6M12 7.6V9a2 2 0 01-2 2H5.6" />
            </svg>
        </span>
    );
}

function PinGlyph() {
    return (
        <span className="composer-pr-decoration shrink-0 text-gh-ink-strong dark:text-gh-ink-dark-soft" aria-hidden="true" title={tr('chat.pinnedToThisChat')}>
            <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
                <path d="M5.8 2.5h4.4M6.6 2.5l-.5 4.3L4 8.7h8L9.9 6.8l-.5-4.3" />
                <path d="M8 8.7v4.8" />
            </svg>
        </span>
    );
}

function RefreshButton({ itemKey, onRefresh, refreshing }: { itemKey: string; onRefresh: (key: string) => void; refreshing?: boolean }) {
    return (
        <button
            type="button"
            onClick={() => onRefresh(itemKey)}
            disabled={refreshing}
            className="shrink-0 inline-flex h-[22px] w-[22px] items-center justify-center rounded-md border-none bg-transparent text-gh-ink-strong hover:bg-black/[0.05] hover:text-accent dark:text-gh-ink-dark-soft dark:hover:bg-white/[0.08] dark:hover:text-accent-dark cursor-pointer leading-none disabled:cursor-default disabled:opacity-60 disabled:hover:bg-transparent"
            aria-label={tr('chat.refreshPullRequestStatus')}
            title={refreshing ? tr('chat.refreshing') : tr('chat.refreshStatus')}
            data-testid={`composer-pr-chip-refresh-${itemKey}`}
            data-refreshing={refreshing ? 'true' : 'false'}
        >
            <svg
                width="12"
                height="12"
                viewBox="0 0 16 16"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.5"
                strokeLinecap="round"
                strokeLinejoin="round"
                aria-hidden="true"
                className={cn(refreshing && 'animate-spin')}
            >
                <path d="M13.6 8a5.6 5.6 0 1 1-1.64-3.96" />
                <path d="M13.5 2.4V5H10.9" />
            </svg>
        </button>
    );
}

function DismissButton({ itemKey, onDismiss }: { itemKey: string; onDismiss: (key: string) => void }) {
    return (
        <button
            type="button"
            onClick={() => onDismiss(itemKey)}
            className="shrink-0 inline-flex h-[22px] w-[22px] items-center justify-center rounded-md border-none bg-transparent text-gh-ink-strong hover:bg-black/[0.05] hover:text-gh-danger dark:text-gh-ink-dark-soft dark:hover:bg-white/[0.08] dark:hover:text-[#f85149] cursor-pointer leading-none"
            aria-label={tr('chat.dismissPullRequest')}
            title={tr('common.dismiss')}
            data-testid={`composer-pr-chip-dismiss-${itemKey}`}
        >
            ✕
        </button>
    );
}

/**
 * Resolves a PR author to a short display alias for the composer chip, in priority order: `displayName` → local-part
 * of `email` (text before `@`) → `String(id)`.
 */
function resolveAuthorAlias(author: PrIdentity | undefined): string {
    if (!author) return '';
    const displayName = author.displayName?.trim();
    if (displayName) return displayName;
    const emailLocal = author.email?.split('@')[0]?.trim();
    if (emailLocal) return emailLocal;
    if (author.id !== undefined && author.id !== null) {
        const id = String(author.id).trim();
        if (id) return id;
    }
    return '';
}

/**
 * Muted `by <alias>` label rendered right after the PR title in the ready chip. Text-only (no avatar / person icon),
 * non-bold, with the full alias in a `title` tooltip. Callers omit it entirely when the alias is empty or the
 * container is narrow, so it renders nothing defensively for an empty alias too.
 */
function AuthorLabel({ alias }: { alias: string }) {
    if (!alias) return null;
    return (
        <span
            className="composer-pr-author min-w-0 max-w-[12rem] shrink-[10] truncate text-gh-ink-strong dark:text-gh-ink-dark-soft"
            data-testid="composer-pr-chip-author"
            title={alias}
        >
            {tr('chat.byAlias', { alias })}
        </span>
    );
}

function StatusBadge({ status }: { status: string }) {
    const badge = prStatusBadge(status);
    return (
        <span
            className={cn('composer-pr-badge shrink-0 inline-flex items-center gap-1 rounded-full px-1.5 py-0.5 text-[10px] font-medium', badge.className)}
            data-testid="composer-pr-chip-status"
            data-status={status}
            aria-label={badge.label}
            title={badge.label}
        >
            <span aria-hidden="true">{badge.emoji}</span>
            <span className="composer-pr-label">{badge.label}</span>
        </span>
    );
}

function ReviewersBadge({ item }: { item: PrStatusCardItem }) {
    const [open, setOpen] = React.useState(false);
    const anchorRef = React.useRef<HTMLButtonElement | null>(null);

    if (item.reviewersState !== 'ready') return null;
    const reviewers = item.reviewers ?? [];
    if (reviewers.length === 0) return null;

    const summary = summarizeReviewerApprovals(reviewers);
    const tone =
        summary.blockedCount > 0
            ? 'bg-[#ffebe9] text-gh-danger dark:bg-[#f85149]/20 dark:text-[#f85149]'
            : summary.waitingCount > 0
                ? 'bg-yellow-100 text-yellow-800 dark:bg-yellow-900/40 dark:text-yellow-200'
                : 'bg-[#dafbe1] text-[#1a7f37] dark:bg-[#238636]/25 dark:text-success-dark';
    const titleParts = [
        tr('chat.approvedOfTotalReviewersApproved', { approved: summary.approvedCount, total: summary.total }),
        summary.waitingCount > 0 ? tr('chat.waitingCountWaiting', { waitingCount: summary.waitingCount }) : '',
        summary.blockedCount > 0 ? tr('chat.blockedCountBlocked', { blockedCount: summary.blockedCount }) : '',
    ].filter(Boolean);

    return (
        <>
            <button
                ref={anchorRef}
                type="button"
                className={cn(
                    'composer-pr-badge shrink-0 inline-flex items-center gap-1 rounded-full border-none px-1.5 py-0.5 text-[10px] font-medium',
                    'cursor-pointer hover:brightness-95 dark:hover:brightness-110',
                    tone,
                )}
                data-testid="composer-pr-chip-reviewers"
                data-approved={summary.approvedCount}
                data-total={summary.total}
                data-waiting={summary.waitingCount}
                data-blocked={summary.blockedCount}
                title={tr('chat.titlePartsClickToViewReviewers', { titleParts: titleParts.join(' - ') })}
                aria-label={titleParts.join(' - ')}
                aria-haspopup="dialog"
                aria-expanded={open}
                onClick={() => setOpen(prev => !prev)}
            >
                <span aria-hidden="true">{summary.blockedCount > 0 ? '!' : summary.waitingCount > 0 ? '...' : '✓'}</span>
                {summary.approvedCount}/{summary.total}<span className="composer-pr-label"> {summary.total === 1 ? tr('chat.reviewer') : tr('chat.reviewers')}</span>
            </button>
            {open && (
                <ComposerPrReviewersPopover
                    anchorRef={anchorRef}
                    summary={summary}
                    prNumber={item.pr?.number ?? item.number}
                    itemKey={item.key}
                    onClose={() => setOpen(false)}
                />
            )}
        </>
    );
}

/**
 * Compact CI-checks count (e.g. `✓ 10/30` = passing / total), tinted by the worst-active status: red when any check
 * is failing, amber on warnings, blue while any are pending/running, green once all reported checks pass. Renders
 * nothing until the eager checks fetch resolves with at least one check, so a chat whose PR reports no CI stays
 * quiet.
 *
 * Every check is reachable there — the popover's count rows filter its list — so a fully green PR can still be
 * drilled into, and the CI auto-fix monitor stays armable before any failure.
 */
function ChecksBadge({ item, autoFix, autoMerge }: { item: PrStatusCardItem; autoFix?: UsePrAutoFixTriggerResult; autoMerge?: UsePrAutoMergeMutationResult }) {
    const [open, setOpen] = React.useState(false);
    const anchorRef = React.useRef<HTMLButtonElement | null>(null);
    // Auto-archive lives in the chat workspace's Settings panel tab; offered only
    // when that workspace owns the panel hosting this chat.
    const openPanelResource = usePanelWorkspaceResourceOpener(item.repoId);

    if (item.checksState !== 'ready') return null;
    const rows = item.checks ?? [];
    if (rows.length === 0) return null;
    const s = summarizeCheckRows(rows);

    const tone =
        s.failing > 0
            ? 'bg-[#ffebe9] text-gh-danger dark:bg-[#f85149]/20 dark:text-[#f85149]'
            : s.warning > 0
                ? 'bg-yellow-100 text-yellow-800 dark:bg-yellow-900/40 dark:text-yellow-200'
                : s.pending > 0
                    ? 'bg-accent-tint text-accent dark:bg-accent-dark/25 dark:text-accent-dark'
                    : 'bg-[#dafbe1] text-[#1a7f37] dark:bg-[#238636]/25 dark:text-success-dark';
    const glyph = s.failing > 0 ? '✕' : s.warning > 0 ? '⚠' : s.pending > 0 ? '●' : '✓';

    const detail = [
        s.failing > 0 ? tr('chat.failingFailing', { failing: s.failing }) : '',
        s.warning > 0 ? tr('chat.warningWarning', { warning: s.warning }) : '',
        s.pending > 0 ? tr('chat.pendingPending', { pending: s.pending }) : '',
    ].filter(Boolean).join(' · ');
    const title = `${tr('chat.passingOfTotalChecks', { passing: s.passing, total: s.total })}${detail ? ` — ${detail}` : ''}`;

    const baseClass = cn(
        'composer-pr-badge shrink-0 inline-flex items-center gap-1 rounded-full px-1.5 py-0.5 font-mono text-[10px] font-medium',
        tone,
    );
    const content = (
        <>
            <span aria-hidden="true">{glyph}</span>
            {s.passing}/{s.total}
        </>
    );

    const failed = rows.filter(row => row.status === 'failure');

    // `autoFix` is only supplied when the chip wires auto-fix, so the controls always render; `disabledReason` (set
    // when the PR/conversation context is unresolved or a call is in flight) disables both controls, while
    // `fixNowDisabledReason` disables only "Fix now" when nothing is failing yet.
    const popoverAutoFix: ComposerPrChecksAutoFix | undefined = autoFix
        ? {
            armed: autoFix.armed,
            busy: autoFix.busy,
            ciOnly: autoFix.ciOnly,
            status: autoFix.status,
            onUpgrade: () => { void autoFix.upgrade(); },
            disabledReason: autoFix.disabledReason,
            fixNowDisabledReason: autoFix.repairInFlight ? tr('chat.aPrRepairIsAlreadyIn')
                : failed.length === 0 ? tr('chat.noFailingChecksToFix') : null,
            onToggle: next => {
                void (next ? autoFix.arm() : autoFix.disarm());
            },
            onFixNow: () => {
                void autoFix.fixNow(failed.map(row => ({ name: row.name, detailsUrl: row.detailsUrl })));
            },
        }
        : undefined;
    const openHref = item.pr?.url || item.url;
    const openArchiveSettings = openPanelResource
        ? () => openPanelResource('settings', { settingsSection: 'preferences' })
        : undefined;
    const popoverAutoMerge = autoMerge
        ? { enabled: autoMerge.enabled, busy: autoMerge.busy, disabledReason: autoMerge.disabledReason, onToggle: (next: boolean) => { void autoMerge.toggle(next); } }
        : undefined;

    return (
        <>
            <button
                ref={anchorRef}
                type="button"
                className={cn(baseClass, 'cursor-pointer border-none hover:brightness-95 dark:hover:brightness-110')}
                data-testid="composer-pr-chip-checks"
                data-passing={s.passing}
                data-total={s.total}
                data-failing={s.failing}
                title={tr('chat.titleClickToViewChecks', { title })}
                aria-haspopup="dialog"
                aria-expanded={open}
                onClick={() => setOpen(prev => !prev)}
            >
                {content}
            </button>
            {open && (
                <ComposerPrChecksPopover
                    anchorRef={anchorRef}
                    failed={failed}
                    allRows={rows}
                    prNumber={item.pr?.number ?? item.number}
                    itemKey={item.key}
                    onClose={() => setOpen(false)}
                    autoFix={popoverAutoFix}
                    openHref={openHref}
                    autoMerge={popoverAutoMerge}
                    onOpenArchiveSettings={openArchiveSettings}
                />
            )}
        </>
    );
}

/** "Auto-fix on" indicator shown on the chip while a CI monitor is armed. */
function AutoFixOnBadge({ itemKey }: { itemKey: string }) {
    return (
        <span
            className="composer-pr-badge shrink-0 inline-flex items-center gap-1 rounded-full px-1.5 py-0.5 text-[10px] font-medium bg-[#dafbe1] text-[#1a7f37] dark:bg-[#238636]/25 dark:text-success-dark"
            data-testid={`composer-pr-chip-autofix-badge-${itemKey}`}
            title={tr('chat.ciAutoFixIsOnFor')}
            aria-label={tr('chat.ciAutoFixIsOnFor')}
        >
            <span aria-hidden="true">⚡</span>
            <span className="composer-pr-label">{tr('chat.autoFixOn')}</span>
        </span>
    );
}

interface PrLinkTarget {
    href: string;
    external: boolean;
}

function getPrLinkTarget(item: PrStatusCardItem, number: number | string, ownerId: string, scopeId?: string): PrLinkTarget {
    const providerUrl = item.pr?.url || item.url;
    if (providerUrl) {
        return { href: providerUrl, external: true };
    }
    return { href: buildPrDetailHash(ownerId, number, scopeId), external: false };
}

function externalLinkAttrs(external: boolean): Pick<React.AnchorHTMLAttributes<HTMLAnchorElement>, 'target' | 'rel'> {
    return external ? { target: '_blank', rel: 'noopener noreferrer' } : {};
}

function ViewLink({ target, itemKey }: { target: PrLinkTarget; itemKey: string }) {
    return (
        <a
            href={target.href}
            {...externalLinkAttrs(target.external)}
            className="composer-pr-view shrink-0 inline-flex items-center gap-1 h-[22px] px-2 rounded-md bg-accent text-white text-[11px] font-medium no-underline hover:bg-accent-strong dark:bg-accent dark:hover:bg-accent-dark"
            data-testid={`composer-pr-chip-view-${itemKey}`}
            title={tr('chat.viewPullRequest')}
            aria-label={tr('chat.viewPullRequest')}
        >
            <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="M1.5 8S4 3.5 8 3.5 14.5 8 14.5 8 12 12.5 8 12.5 1.5 8 1.5 8z" />
                <circle cx="8" cy="8" r="1.8" />
            </svg>
            <span className="composer-pr-label">{tr('chat.view')}</span>
        </a>
    );
}

export function ComposerPrChip({ item, onDismiss, onRetry, onRefresh, refreshing, autoFix }: ComposerPrChipProps) {
    const number = item.pr?.number ?? item.number;
    const host = useUnifiedPanelHost();
    const owner = useWorkspaceOwner(item.repoId);
    const ownerId = owner?.selectionId ?? (host?.workspaceId === item.repoId ? host.routingRef ?? item.repoId : item.repoId);
    const linkTarget = getPrLinkTarget(item, number, ownerId, host?.routingRef ?? host?.workspaceId);

    // Self-measure the chip's own row width so the author label can hide when the composer pane is narrow, mirroring
    // FollowUpInputArea's `isToolbarNarrow`. All states attach the ref so observation starts even when PR details are
    // still loading and survives the transition to ready. The `width > 0` guard keeps the author visible until the
    // first measurement, so it never flashes hidden before ResizeObserver reports a width.
    const rowRef = React.useRef<HTMLDivElement | null>(null);
    const rowWidth = useContainerWidth(rowRef);
    const authorHidden = rowWidth.width > 0 && rowWidth.isNarrow;

    // Per-PR CI auto-fix lifecycle. The hook is inert until the chip wires auto-fix AND the PR/conversation context
    // resolves, so it's safe to call in every render state.
    const autoFixState = usePrAutoFixTrigger({
        enabled: autoFix !== undefined,
        workspaceId: autoFix?.workspaceId,
        processId: autoFix?.processId,
        originId: item.originId,
        prId: item.prId,
        prNumber: number,
    });

    const autoMergeState = usePrAutoMergeMutation({
        workspaceId: autoFix?.workspaceId,
        repositoryWorkspaceId: getWorkspaceIdFromSelectionId(item.repoId),
        originId: item.originId,
        prId: item.prId,
        currentEnabled: item.pr?.autoMerge?.enabled ?? false,
    });

    if (item.state === 'loading') {
        return (
            <div ref={rowRef} className={ROW_CLASS} data-testid="composer-pr-chip" data-state="loading" data-pr-key={item.key}>
                <GitGlyph />
                <span className="shrink-0 font-mono text-[11px] font-medium text-gh-ink-strong dark:text-gh-ink-dark-soft">#{number}</span>
                <span className="h-3 min-w-0 flex-1 max-w-[12rem] animate-pulse rounded bg-[#d0d7de] dark:bg-[#30363d]" />
                <span className="shrink-0 text-gh-ink-strong dark:text-gh-ink-dark-soft">{tr('common.loading')}</span>
                <DismissButton itemKey={item.key} onDismiss={onDismiss} />
            </div>
        );
    }

    if (item.state === 'error') {
        return (
            <div ref={rowRef} className={ROW_CLASS} data-testid="composer-pr-chip" data-state="error" data-pr-key={item.key} role="alert">
                <GitGlyph />
                <span className="shrink-0 font-mono text-[11px] font-medium text-gh-ink-strong dark:text-gh-ink-dark-soft">#{number}</span>
                <span className="min-w-0 flex-1 truncate text-gh-danger dark:text-[#f85149]">
                    {item.error || tr('chat.failedToLoadPullRequest')}
                </span>
                {onRetry && (
                    <button
                        type="button"
                        className="shrink-0 rounded px-1.5 py-0.5 font-medium text-accent dark:text-accent-dark hover:bg-black/[0.05] dark:hover:bg-white/[0.08] cursor-pointer"
                        data-testid={`composer-pr-chip-retry-${item.key}`}
                        onClick={() => onRetry(item.key)}
                    >
                        {tr('common.retry')}
                    </button>
                )}
                <ViewLink target={linkTarget} itemKey={item.key} />
                <DismissButton itemKey={item.key} onDismiss={onDismiss} />
            </div>
        );
    }

    // ready
    const pr = item.pr;
    const diff = pr?.diffStats;
    const authorAlias = resolveAuthorAlias(pr?.author);
    return (
        <div ref={rowRef} className={ROW_CLASS} data-testid="composer-pr-chip" data-state="ready" data-pr-key={item.key}>
            <GitGlyph />
            <PinGlyph />
            <a
                href={linkTarget.href}
                {...externalLinkAttrs(linkTarget.external)}
                className="shrink-0 font-mono text-[11px] font-medium text-gh-ink-strong dark:text-gh-ink-dark-soft no-underline hover:text-accent dark:hover:text-accent-dark hover:underline"
                data-testid={`composer-pr-chip-num-${item.key}`}
                title={tr('chat.openFullPr')}
            >
                #{number}
            </a>
            <span
                className="min-w-0 flex-auto truncate font-semibold text-gh-ink dark:text-[#c9d1d9]"
                data-testid="composer-pr-chip-title"
                title={pr?.title}
            >
                {pr?.title}
            </span>
            {!authorHidden && <AuthorLabel alias={authorAlias} />}
            {pr && <StatusBadge status={pr.status} />}
            <ReviewersBadge item={item} />
            <ChecksBadge item={item} autoFix={autoFix ? autoFixState : undefined} autoMerge={autoFix ? autoMergeState : undefined} />
            {autoFix && autoFixState.armed && <AutoFixOnBadge itemKey={item.key} />}
            {diff && (
                <span className="composer-pr-secondary shrink-0 font-mono text-[11px]" data-testid="composer-pr-chip-diff">
                    <span className="font-semibold text-[#1a7f37] dark:text-success-dark">+{diff.additions}</span>{' '}
                    <span className="font-semibold text-gh-danger dark:text-[#f85149]">−{diff.deletions}</span>
                </span>
            )}
            {onRefresh && <RefreshButton itemKey={item.key} onRefresh={onRefresh} refreshing={refreshing} />}
            <ViewLink target={linkTarget} itemKey={item.key} />
            <DismissButton itemKey={item.key} onDismiss={onDismiss} />
        </div>
    );
}
