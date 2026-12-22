import { useState, useEffect, useMemo, useCallback } from 'react';
import type { HTMLAttributes } from 'react';
import { listDiffCommentsForRange } from '../../../utils/diffCommentApi';
import type { FileChange } from '../diff/FileTree';
import type { GitCommitItem } from '../commits/CommitList';
import type { BranchRangeInfo } from './BranchChanges';
import { useGitReviewPopOut, gitReviewBranchPopOutKey } from '../../../contexts/GitReviewPopOutContext';
import { buildGitBranchRangePopOutUrl } from '../../../layout/Router';
import { createGitRangeContextDragPayload, writePointerContextDragData } from '../../chat/sessionContextDrag';
import { lookupCloneBaseUrl, resolveCloneRoute } from '../../../repos/cloneRegistry';
import { useCloneBaseUrl } from '../../../repos/cloneRouting';
import { getGitReviewClient } from '../diff/diffSource';
import type { GitRangeBaseMode } from '@plusplusoneplusplus/coc-shared/coc';
import { popOutOpened } from '../../../utils/popOutWindow';
import { GitFileReview } from '../diff/GitFileReview';
import { createBranchRangeDiffSource } from '../diff/diffSource';
import { CommitDetail } from '../commits/CommitDetail';
import { BranchSubmitPrButton } from './BranchSubmitPrButton';
import { ReviewViewIdentity, type CommitPickerOptions } from '../commits/CommitHashPicker';
import { CommitDetailIcon } from '../commits/CommitDetailIcon';
import type { GitReviewToolbarAction } from '../diff/GitReviewToolbar';
import { tr } from '../../../../i18n';

export interface BranchRangeOverviewProps {
    workspaceId: string;
    attachmentDestinationId?: string;
    range: BranchRangeInfo;
    commits?: GitCommitItem[];
    files?: FileChange[];
    unpushedCount?: number;
    onFileSelect?: (filePath: string) => void;
    onNavigateToFile?: (filePath: string, target: 'first' | 'last') => void;
    onAllCommentsClick?: () => void;
    onAskAI?: () => void;
    onQueueTask?: () => void;
    isPopOut?: boolean;
    scrollToFilePath?: string | null;
    initialHunkTarget?: 'first' | 'last';
    baseMode?: GitRangeBaseMode;
    onBaseModeChange?: (mode: GitRangeBaseMode) => void;
    /** The commit/view switcher every Git review header shows; absent in pop-outs. */
    switcher?: CommitPickerOptions;
}

export function BranchRangeOverview(props: BranchRangeOverviewProps) {
    const owner = props.attachmentDestinationId;
    const endpoint = useCloneBaseUrl(owner === props.workspaceId ? undefined : owner ?? props.workspaceId);
    if (owner && owner !== props.workspaceId && resolveCloneRoute(owner).kind === 'unresolved-remote') {
        return <div role="alert" className="p-2 text-xs">{tr('git.gitReviewOwnerIsUnavailable')}</div>;
    }
    // Resolved commit identities, not mutable HEAD/ref labels, scope review state.
    const identity = JSON.stringify([props.attachmentDestinationId ?? props.workspaceId, props.workspaceId,
        endpoint, props.baseMode, props.range.mergeBase, props.range.baseRef, props.range.headRef,
        props.range.baseSha, props.range.headSha, props.range.commits?.map(commit => commit.hash), props.files]);
    return <BranchReview key={identity} {...props} comparisonKey={identity} />;
}
function BranchReview({ workspaceId, attachmentDestinationId, range, files = [], onFileSelect, onNavigateToFile,
    onAllCommentsClick, onAskAI, onQueueTask, isPopOut, scrollToFilePath, initialHunkTarget,
    baseMode = 'default-branch', onBaseModeChange, switcher, comparisonKey }: BranchRangeOverviewProps & { comparisonKey: string }) {
    const [scope, setScope] = useState('');
    const [branchCommentCount, setBranchCommentCount] = useState(0);
    const { markPoppedOut } = useGitReviewPopOut();
    // Only server-provided range commits are eligible; the history page may be filtered or incomplete.
    const commits = range.commits ?? [];
    const selectedCommit = commits.find(commit => commit.hash === scope);
    const sessionContextPayload = createGitRangeContextDragPayload(range, { activeWorkspaceId: workspaceId });
    const revision = JSON.stringify([range.baseSha ?? range.mergeBase, range.headSha ?? commits[0]?.hash, range.baseRef]);
    const source = useMemo(() => createBranchRangeDiffSource(workspaceId, {
        files: files.map(file => file.path), baseMode, range, revision,
        routingTarget: attachmentDestinationId === workspaceId ? null : attachmentDestinationId,
    }), [workspaceId, files, baseMode, range, revision, attachmentDestinationId]);
    useEffect(() => {
        let cancelled = false;
        // Range file comments are stored under fixed refs, not the resolved range refs.
        Promise.resolve().then(() => listDiffCommentsForRange(workspaceId, 'branch-base', 'branch-head', getGitReviewClient(workspaceId, attachmentDestinationId === workspaceId ? null : attachmentDestinationId)))
            .then(comments => { if (!cancelled) setBranchCommentCount(comments.length); })
            .catch(() => { if (!cancelled) setBranchCommentCount(0); });
        return () => { cancelled = true; };
    }, [workspaceId, attachmentDestinationId]);
    const handlePopOut = useCallback(() => {
        const cloneBaseUrl = attachmentDestinationId === workspaceId ? undefined : lookupCloneBaseUrl(attachmentDestinationId ?? workspaceId);
        const url = buildGitBranchRangePopOutUrl(workspaceId, cloneBaseUrl, baseMode, attachmentDestinationId);
        if (popOutOpened(window.open(url, `coc-git-review-branch-${workspaceId}`, 'width=1200,height=800'))) markPoppedOut(gitReviewBranchPopOutKey(workspaceId));
    }, [workspaceId, attachmentDestinationId, baseMode, markPoppedOut]);
    const actions: GitReviewToolbarAction[] = [
        ...(onAllCommentsClick ? [{ id: 'comments', label: tr('git.showAllBranchComments'), icon: <CommitDetailIcon name="chat" />, onClick: onAllCommentsClick, count: branchCommentCount, testId: 'branch-range-comments-btn' }] : []),
        ...(onAskAI ? [{ id: 'ask-ai', label: tr('git.askAiAboutBranchChanges'), icon: <CommitDetailIcon name="spark" />, onClick: onAskAI, testId: 'branch-range-ask-ai-btn' }] : []),
        ...(onQueueTask ? [{ id: 'task', label: tr('git.queueATaskAboutBranchChanges'), icon: <span aria-hidden="true">{tr('git.task')}</span>, onClick: onQueueTask }] : []),
        ...(!isPopOut ? [{ id: 'popout', label: tr('git.openInNewWindow'), icon: <CommitDetailIcon name="out" />, onClick: handlePopOut, testId: 'branch-range-popout-btn' }] : []),
    ];
    // The same title + switcher identity a commit or uncommitted changes show.
    const identity = <ReviewViewIdentity title={range.branchName || range.headRef} viewId="branch-range" picker={switcher} titleProps={{
        draggable: !!sessionContextPayload,
        'data-session-context-source': sessionContextPayload ? 'true' : undefined,
        'data-session-context-kind': sessionContextPayload ? 'range' : undefined,
        onDragStart: sessionContextPayload ? event => writePointerContextDragData(event.dataTransfer, sessionContextPayload) : undefined,
        title: sessionContextPayload ? tr('git.labelDragToAttachAsRange', { label: sessionContextPayload.label }) : range.headRef,
    } as HTMLAttributes<HTMLElement>} />;
    // Comparison details sit under the toolbar, where a commit shows its own details.
    const details = <div className="flex shrink-0 flex-wrap items-center gap-1 px-2 py-1 text-[11px] text-[#1e1e1e] dark:text-[#cccccc] border-b border-[#e0e0e0] dark:border-[#3c3c3c]" data-testid="branch-commit-strip-header">
        {onBaseModeChange ? <select className="bg-transparent text-inherit dark:[color-scheme:dark] min-h-7 max-w-[190px]" aria-label={tr('git.comparisonBase')} value={baseMode} onChange={event => onBaseModeChange(event.target.value as GitRangeBaseMode)}>
            <option value="default-branch">{tr('git.vsBaseRef', { baseRef: baseMode === 'default-branch' ? range.baseRef : tr('git.defaultBranch') })}</option><option value="upstream">{tr('git.unpushedValue', { value: baseMode === 'upstream' ? ` · ${range.baseRef}` : '' })}</option>
        </select> : <span className="text-[#848484]">{tr('git.vsBaseRef', { baseRef: range.baseRef })}</span>}
        <select className="bg-transparent text-inherit dark:[color-scheme:dark] min-h-7 max-w-[260px]" aria-label={tr('git.commitScope')} value={scope} onChange={event => setScope(event.target.value)}>
            <option value="">{tr('git.allCommitCountCommits', { commitCount: range.commitCount })}</option>{!commits.length && range.commitCount > 0 && <option disabled>{tr('git.commitScopeUnavailable')}</option>}{range.commitCount > commits.length && commits.length > 0 && <option disabled>{tr('git.showingNewestCountCommits', { count: commits.length })}</option>}{commits.map(commit => <option key={commit.hash} value={commit.hash}>{commit.shortHash} {commit.subject}</option>)}
        </select>
        <span className="text-[#16825d]">+{range.additions}</span><span className="text-[#d32f2f]">−{range.deletions}</span>
        {range.baseModeFallback && <span className="text-[#848484]" data-testid="branch-range-base-fallback">{tr('git.noUpstreamShowingVsBaseRef', { baseRef: range.baseRef })}</span>}
        <span className="flex-1" />
        {!isPopOut && <BranchSubmitPrButton workspaceId={workspaceId} range={range} />}
    </div>;
    // A scoped commit keeps the switcher; its "Branch changes" entry returns to the whole range.
    const scopedSwitcher = switcher && {
        ...switcher,
        views: switcher.views?.map(view => view.id === 'branch-range' ? { ...view, onSelect: () => setScope('') } : view),
    };
    return <div className="commit-detail flex flex-col h-full min-w-0 overflow-hidden" data-testid="branch-range-review">
        {selectedCommit ? <>
            {details}
            <CommitDetail key={selectedCommit.hash} workspaceId={workspaceId} attachmentDestinationId={attachmentDestinationId} hash={selectedCommit.hash} commit={selectedCommit} isPopOut={isPopOut} commitPicker={scopedSwitcher} />
        </> : <GitFileReview workspaceId={workspaceId} attachmentDestinationId={attachmentDestinationId} comparisonKey={comparisonKey}
            header={{ identity, actions, below: details }}
            files={files} source={source} selectedPath={scrollToFilePath} initialHunkTarget={initialHunkTarget}
            onSelect={onNavigateToFile ?? (onFileSelect ? path => onFileSelect(path) : undefined)} />}
    </div>;
}
