/**
 * Parts shared by the two single-file diff panels: `FileDiffPanel` (commits,
 * branch ranges, PRs) and `WorkingTreeFileDiff` (staged / unstaged / untracked).
 *
 * Each panel keeps its own data loading and header; these render the classic
 * diff viewer, the truncation and search notices, and the comment sidebar and
 * popovers wired to `useDiffComments` + `useDiffPanelComments`.
 */

import type { ComponentProps, Ref } from 'react';
import { Button } from '../../../ui';
import { CommentSidebar } from '../../../tasks/comments/CommentSidebar';
import { CommentPopover } from '../../../tasks/comments/CommentPopover';
import { InlineCommentPopup } from '../../../tasks/comments/InlineCommentPopup';
import { UnifiedDiffViewer, type UnifiedDiffViewerHandle } from './UnifiedDiffViewer';
import { SideBySideDiffViewer } from './SideBySideDiffViewer';
import type { useDiffComments } from '../hooks/useDiffComments';
import type { useDiffPanelComments } from './useDiffPanelComments';

type DiffCommentActions = ReturnType<typeof useDiffComments>;
type DiffPanelCommentState = ReturnType<typeof useDiffPanelComments>;
type SharedViewerProps = Omit<ComponentProps<typeof UnifiedDiffViewer>, 'ref' | 'hideFileHeaders'>;

/** The classic (non-Monaco) diff in the current view mode. */
export function ClassicDiffViewer({ viewMode, viewerRef, hideFileHeaders, ...props }: SharedViewerProps & {
    viewMode: string;
    viewerRef: Ref<UnifiedDiffViewerHandle>;
    /** Unified only: drop the raw git preamble when the header already names the file. */
    hideFileHeaders?: boolean;
}) {
    return viewMode === 'split'
        ? <SideBySideDiffViewer ref={viewerRef} {...props} />
        : <UnifiedDiffViewer ref={viewerRef} hideFileHeaders={hideFileHeaders} {...props} />;
}

const NOTICE = 'flex items-center gap-2 px-4 py-2 text-xs bg-[#fff3cd] dark:bg-[#3a3000] border-t border-[#e0e0e0] dark:border-[#3c3c3c]';

export function DiffTruncationBanner({ totalLines, onLoadFull }: { totalLines: number; onLoadFull: () => void }) {
    return (
        <div className={NOTICE} data-testid="diff-truncation-banner">
            <span>Diff truncated (showing first 5,000 of {totalLines.toLocaleString()} lines).</span>
            <button
                className="text-[#0366d6] dark:text-[#8577f5] underline hover:no-underline font-medium"
                onClick={onLoadFull}
                data-testid="load-full-diff-btn"
            >
                Load full diff
            </button>
        </div>
    );
}

export function FullContextUnavailableBanner() {
    return (
        <div className={NOTICE} data-testid="full-context-unavailable-banner">
            <span>Full-file context unavailable for this file after trying to load the PR commits. Showing hunk diff instead.</span>
        </div>
    );
}

/** A search hit on a line the patch does not show; the Editor view can show it. */
export function SearchOutsidePatchNotice({ side, line, onOpenEditor }: {
    side: string;
    line: number;
    onOpenEditor?: () => void;
}) {
    return (
        <div className="flex items-center gap-2 px-4 py-2 text-xs" role="status" data-testid="search-outside-patch">
            <span>{side.toUpperCase()} line {line} is outside the displayed diff.</span>
            {onOpenEditor && (
                <Button variant="secondary" size="sm" onClick={onOpenEditor}>
                    Open in Editor view
                </Button>
            )}
        </div>
    );
}

/** Ask AI on a comment, as both the sidebar and the popover call it. */
function askAIHandler(actions: DiffCommentActions) {
    return (id: string, commandId: string, customQuestion?: string) => {
        void actions.askAI(id, { commandId, customQuestion });
    };
}

export function DiffCommentSidebar({ workspaceId, filePath, actions, sendComments, onCommentClick, onFixWithAI, onClose }: {
    workspaceId: string;
    filePath: string;
    actions: DiffCommentActions;
    sendComments: Partial<ComponentProps<typeof CommentSidebar>>;
    onCommentClick: ComponentProps<typeof CommentSidebar>['onCommentClick'];
    onFixWithAI?: (id: string) => void;
    onClose: () => void;
}) {
    return (
        <CommentSidebar
            taskId={workspaceId}
            filePath={filePath}
            comments={actions.comments}
            loading={actions.loading}
            onResolve={(id) => { void actions.resolveComment(id); }}
            onUnresolve={(id) => { void actions.unresolveComment(id); }}
            onDelete={(id) => { void actions.deleteComment(id); }}
            onEdit={(id, text) => { void actions.updateComment(id, { comment: text }); }}
            onAskAI={askAIHandler(actions)}
            {...sendComments}
            onFixWithAI={onFixWithAI}
            onCommentClick={onCommentClick}
            aiLoadingIds={actions.aiLoadingIds}
            aiErrors={actions.aiErrors}
            onClearAiError={actions.clearAiError}
            resolvingIds={actions.resolvingIds}
            deletingIds={actions.deletingIds}
            onCopyPrompt={actions.copyAllCommentsAsPrompt}
            onClose={onClose}
            data-testid="diff-comment-sidebar"
        />
    );
}

/** The new-comment popup and the open comment's popover. */
export function DiffCommentOverlays({ actions, panel }: { actions: DiffCommentActions; panel: DiffPanelCommentState }) {
    const { popupState, setPopupState, activePopoverComment: active, setActivePopoverComment, popoverPos, handlePopupSubmit } = panel;
    return (
        <>
            {popupState && (
                <InlineCommentPopup
                    position={popupState.position}
                    onSubmit={handlePopupSubmit}
                    onCancel={() => setPopupState(null)}
                />
            )}
            {active && popoverPos && (
                <CommentPopover
                    comment={active}
                    position={popoverPos}
                    onClose={() => setActivePopoverComment(null)}
                    onResolve={(id) => { void actions.resolveComment(id); }}
                    onUnresolve={(id) => { void actions.unresolveComment(id); }}
                    onDelete={(id) => { void actions.deleteComment(id); setActivePopoverComment(null); }}
                    onEdit={(id, text) => { void actions.updateComment(id, { comment: text }); }}
                    onAskAI={askAIHandler(actions)}
                    aiLoading={actions.aiLoadingIds.has(active.id)}
                    aiError={actions.aiErrors.get(active.id) ?? null}
                    onClearAiError={actions.clearAiError}
                    isResolving={actions.resolvingIds.has(active.id)}
                    isDeleting={actions.deletingIds.has(active.id)}
                />
            )}
        </>
    );
}
