/**
 * PopOutGitReviewShell — standalone shell for git commit/branch-range/PR review
 * popped into a separate browser window.
 *
 * Rendered when `window.location.hash` starts with `#popout/git-review`.
 *
 * The shell only owns the window chrome: providers, the top bar, and the
 * review-type dispatch. Route parsing, window lifecycle, the shared review
 * model, and the per-review-type adapters live in `./popoutGitReview/`.
 *
 * URL formats:
 *   Commit:       `/?workspace=<wsId>#popout/git-review/<commitHash>`
 *   Branch-range: `/?workspace=<wsId>#popout/git-review/branch-range`
 *   PR:           `/?workspace=<wsId>&repo=<repoId>#popout/git-review/pr/<prId>`
 */

import { useState } from 'react';
import { AppProvider } from '../contexts/AppContext';
import { QueueProvider } from '../contexts/QueueContext';
import { ThemeProvider } from './ThemeProvider';
import { ToastProvider } from '../contexts/ToastContext';
import { ToastContainer, useToast } from '../ui';
import { useCopyFailureToast } from '../hooks/ui/useCopyFailureToast';
import {
    parsePopOutGitReviewRoute,
    popOutGitReviewLabel,
    registerPopOutCloneBases,
    type PopOutGitReviewParams,
} from './popoutGitReview/popoutGitReviewRoute';
import { usePopOutReviewLifecycle } from './popoutGitReview/usePopOutReviewLifecycle';
import { CommitReviewContent } from './popoutGitReview/CommitReviewContent';
import { PrReviewContent } from './popoutGitReview/PrReviewContent';
import { BranchRangeReviewContent } from './popoutGitReview/BranchRangeReviewContent';
import { tr } from '../../i18n';
import { hasInvalidHashPath } from './routePath';
import { useLocationHash } from './useLocationHash';

export { parsePopOutGitReviewRoute };
export type { PopOutGitReviewParams };

// ── Inner content (uses toast + channel) ───────────────────────────────────────

function PopOutGitReviewContent({ params }: { params: PopOutGitReviewParams }) {
    const { toasts, addToast, removeToast } = useToast();
    useCopyFailureToast(addToast);
    const [commitTitle, setCommitTitle] = useState<string | undefined>(undefined);
    const [prTitle, setPrTitle] = useState<string | undefined>(undefined);
    const [titleExpanded, setTitleExpanded] = useState(true);

    usePopOutReviewLifecycle({ params, prTitle, commitTitle });

    return (
        <ToastProvider value={{ addToast, removeToast, toasts }}>
            <div className="flex flex-col h-dvh bg-white dark:bg-[#1e1e1e]" data-testid="popout-git-review-shell">
                {/* Minimal top bar */}
                <div className="shrink-0 flex flex-col px-4 border-b border-[#e0e0e0] dark:border-[#3c3c3c] bg-[#f8f8f8] dark:bg-[#252526]">
                    {/* Primary title row */}
                    <div className="flex items-center justify-between" style={{ minHeight: 44 }}>
                        <div className="flex flex-1 items-center gap-2 min-w-0">
                            <span className="text-sm">📝</span>
                            <span className="text-sm font-semibold text-[#1e1e1e] dark:text-[#cccccc] truncate" title={commitTitle || prTitle || popOutGitReviewLabel(params)} data-testid="popout-git-review-title">
                                {commitTitle || prTitle || popOutGitReviewLabel(params)}
                            </span>
                            {(commitTitle || prTitle) && (
                                <span className="shrink-0 text-xs text-[#848484]" data-testid="popout-git-review-identifier">{popOutGitReviewLabel(params)}</span>
                            )}
                        </div>
                        {params.reviewType === 'pr' && prTitle && (
                            <button
                                type="button"
                                onClick={() => setTitleExpanded(prev => !prev)}
                                className="ml-2 shrink-0 text-[#848484] hover:text-[#1e1e1e] dark:text-[#666] dark:hover:text-[#ccc] transition-colors"
                                aria-label={titleExpanded ? tr('layout.collapsePrTitle') : tr('layout.expandPrTitle')}
                                data-testid="popout-pr-title-toggle"
                            >
                                <svg width="12" height="12" viewBox="0 0 12 12" fill="currentColor">
                                    {titleExpanded
                                        ? <path d="M6 4l-4 4h8z" />
                                        : <path d="M6 8l4-4H2z" />}
                                </svg>
                            </button>
                        )}
                    </div>
                    {/* Collapsible PR title row */}
                    {params.reviewType === 'pr' && prTitle && titleExpanded && (
                        <div
                            className="pb-2 text-xs text-[#616161] dark:text-[#9d9d9d] truncate"
                            data-testid="popout-pr-title-description"
                            title={prTitle}
                        >
                            {prTitle}
                        </div>
                    )}
                </div>
                {/* Review content with file panel */}
                <div className="flex flex-1 min-h-0 overflow-hidden">
                    {params.reviewType === 'commit' ? (
                        <CommitReviewContent workspaceId={params.workspaceId} commitHash={params.commitHash!} onTitleLoaded={setCommitTitle} attachmentDestinationId={params.sourceSelectionId} />
                    ) : params.reviewType === 'pr' ? (
                        <PrReviewContent workspaceId={params.workspaceId} repoId={params.repoId!} prId={params.prId!} originId={params.originId} onTitleLoaded={setPrTitle} detailsExpanded={titleExpanded} attachmentDestinationId={params.sourceSelectionId} />
                    ) : (
                        <BranchRangeReviewContent workspaceId={params.workspaceId} baseMode={params.baseMode} attachmentDestinationId={params.sourceSelectionId} />
                    )}
                </div>
            </div>
            <ToastContainer toasts={toasts} removeToast={removeToast} />
        </ToastProvider>
    );
}

// ── Shell entry point ──────────────────────────────────────────────────────────

export function PopOutGitReviewShell() {
    const hash = useLocationHash();
    const params = parsePopOutGitReviewRoute(hash, window.location.search);

    // Seed the clone registry so workspace-scoped calls route to the remote server.
    // Must run before any child renders, since the registry is module-level; the
    // helper guards against re-registering the same route on every render.
    registerPopOutCloneBases(params);

    if (!params) {
        return (
            <div className="flex items-center justify-center h-dvh text-sm text-[#848484]">
                {tr(hasInvalidHashPath(hash) ? 'layout.invalidLink' : 'layout.invalidPopOutUrl')}
            </div>
        );
    }

    return (
        <AppProvider>
            <QueueProvider>
                <ThemeProvider>
                    <PopOutGitReviewContent key={`${params.workspaceId}:${params.reviewType}:${params.commitHash ?? params.prId ?? params.baseMode}:${params.repoId}:${params.originId}`} params={params} />
                </ThemeProvider>
            </QueueProvider>
        </AppProvider>
    );
}
