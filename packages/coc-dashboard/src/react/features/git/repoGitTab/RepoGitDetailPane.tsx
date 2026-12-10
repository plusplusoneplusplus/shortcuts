/**
 * RepoGitDetailPane — the Git tab's right-hand detail surface.
 *
 * A pure switch over `RightPanelView`: commit detail, a commit's file diff, the
 * branch-range overview, a branch-range file diff, all working changes
 * (optionally on one file),
 * either all-comments view, a multi-commit summary, or the empty state.
 *
 * Commit review keeps one chat host across overview/file navigation. The same
 * subtree renders inline and portaled into the split-workspace detail region.
 */

import type { ReactNode } from 'react';
import { CommitReviewChat } from '../commits/CommitReviewChat';
import { useCommitChatPresentation } from '../hooks/useCommitChatPresentation';
import type { GitCommitItem } from '../commits/CommitList';
import { CommitDetail } from '../commits/CommitDetail';
import type { CommitDetailProps } from '../commits/CommitDetail';
import type { CommitPickerOptions, CommitPickerView } from '../commits/CommitHashPicker';
import { useCommitContextPayloadBuilder } from '../commits/useCommitListDragController';
import { isSessionContextAttachmentsEnabled } from '../../../utils/config';
import { BranchRangeOverview } from '../branches/BranchRangeOverview';
import { BranchRangeAllComments } from '../branches/BranchRangeAllComments';
import { WorkingTreeAllComments } from '../working-tree/WorkingTreeAllComments';
import { WorkingTreeAllFilesDiff } from '../working-tree/WorkingTreeAllFilesDiff';
import { WorkingChangesSummary } from '../working-tree/WorkingChangesSummary';
import type { BranchRangeInfo } from '../branches/BranchChanges';
import type { GitRangeBaseMode } from '@plusplusoneplusplus/coc-client';
import type { HunkTarget, RightPanelView, WorkingTreeStage } from './types';

export interface RepoGitDetailPaneProps {
    workspaceId: string;
    attachmentDestinationId?: string;
    /** Display name of the owning repository, carried by commit context drags. */
    sourceWorkspaceName?: string;
    view: RightPanelView | null;
    commits: GitCommitItem[];
    /** Load state of `commits`, shown by the commit header's hash switcher. */
    commitsLoading?: boolean;
    onRefreshCommits?: () => void;
    commitsError?: string | null;
    /** Opens another commit in the detail; never a working-tree route. */
    onSelectCommit?: (commit: GitCommitItem) => void;
    /** Opens the branch's outgoing range; offered in the commit switcher while a range exists. */
    onSelectBranchRange?: () => void;
    /** Opens all uncommitted (staged, unstaged and untracked) changes from the commit switcher. */
    onSelectWorkingChanges?: () => void;
    unpushedCount: number;
    /** Upstream `commits` was compared against; null when unknown or filtered. */
    commitsUpstream?: string | null;
    branchRangeData: BranchRangeInfo | null;
    branchRangeFiles: any[];
    baseMode: GitRangeBaseMode;
    onBaseModeChange: (mode: GitRangeBaseMode) => void;
    repoRoot: string | undefined;
    hunkTarget: HunkTarget;
    onBranchFileSelect: (filePath: string) => void;
    onNavigateToBranchFile: (filePath: string, target: 'first' | 'last') => void;
    onNavigateToCommitFile: (hash: string, filePath: string, target: 'first' | 'last') => void;
    /** Reports the file the working-changes review moved to; the review guards unsaved edits itself. */
    onNavigateToWorkingTreeFile: (filePath: string, stage: WorkingTreeStage, target: 'first' | 'last') => void;
    /** Refreshes the working-tree list when a selected untracked file no longer exists on disk. */
    onWorkingTreeFileMissing?: () => void;
    /** An edited working-tree diff reports unsaved edits and its save function here. */
    onDetailDirtyChange?: (isDirty: boolean) => void;
    onDetailRegisterSave?: (save: (() => Promise<boolean>) | null) => void;
    /** Bumped by every working-tree refresh; re-reads the shown working-tree diff. */
    workingChangesRefreshKey?: number;
    /** Refreshes the working-tree list and diff after an edited working-tree diff is saved. */
    onWorkingTreeFileSaved?: () => void;
    onAllBranchCommentsClick: () => void;
    onBranchAskAI: (mode: 'ask' | 'task') => void;
    onCommitClassified: () => void;
}

export function RepoGitDetailPane({
    workspaceId, attachmentDestinationId, sourceWorkspaceName, view, commits, commitsLoading, commitsError, onRefreshCommits, onSelectCommit, onSelectBranchRange, onSelectWorkingChanges, unpushedCount, commitsUpstream, branchRangeData, branchRangeFiles,
    baseMode, onBaseModeChange, repoRoot, hunkTarget, onBranchFileSelect,
    onNavigateToBranchFile, onNavigateToCommitFile, onNavigateToWorkingTreeFile,
    onWorkingTreeFileMissing, onDetailDirtyChange, onDetailRegisterSave, workingChangesRefreshKey, onWorkingTreeFileSaved, onAllBranchCommentsClick, onBranchAskAI, onCommitClassified,
}: RepoGitDetailPaneProps) {
    // One switcher for every review header, so a commit, the branch range and
    // uncommitted changes can always reach each other.
    const contextDrag = useCommitContextPayloadBuilder({
        workspaceId, sourceSelectionId: attachmentDestinationId, sourceWorkspaceName, enabled: isSessionContextAttachmentsEnabled(),
    });
    const switcher: CommitPickerOptions | undefined = onSelectCommit && {
        commits, loading: commitsLoading, error: commitsError, onRefresh: onRefreshCommits, onSelect: onSelectCommit, contextDrag,
        upstream: commitsUpstream ? { name: commitsUpstream, localCount: unpushedCount } : undefined,
        views: pickerViews(branchRangeData, onSelectBranchRange, onSelectWorkingChanges,
            <WorkingChangesSummary workspaceId={workspaceId} attachmentDestinationId={attachmentDestinationId} />),
    };
    if (view?.type === 'commit' || view?.type === 'commit-file') {
        const hash = view.type === 'commit' ? view.commit.hash : view.hash;
        return <CommitReviewDetail
            key={`${attachmentDestinationId ?? workspaceId}:${hash}`}
            workspaceId={workspaceId}
            attachmentDestinationId={attachmentDestinationId}
            hash={hash}
            commit={view.type === 'commit' ? view.commit : view.commit ?? commits.find(c => c.hash === hash)}
            filePath={view.type === 'commit-file' ? view.filePath : undefined}
            hunkTarget={hunkTarget}
            onNavigateToCommitFile={onNavigateToCommitFile}
            onCommitClassified={onCommitClassified}
            commitPicker={switcher}
        />;
    }

    // A restored branch view can outlive its branch range (the user has since
    // switched to the default branch): say so instead of rendering a range
    // that is not there.
    if ((view?.type === 'branch-range' || view?.type === 'branch-range-comments' || view?.type === 'branch-file') && !branchRangeData) {
        return (
            <div className="flex-1 flex items-center justify-center text-sm text-[#848484]" data-testid="git-detail-no-branch-range">
                No branch changes to show
            </div>
        );
    }

    if (view?.type === 'branch-range' || view?.type === 'branch-file') {
        return (
            <BranchRangeOverview
                attachmentDestinationId={attachmentDestinationId}
                workspaceId={workspaceId}
                range={branchRangeData!}
                commits={commits}
                unpushedCount={unpushedCount}
                files={branchRangeFiles}
                scrollToFilePath={view.type === 'branch-file' ? view.filePath : undefined}
                initialHunkTarget={hunkTarget}
                onNavigateToFile={onNavigateToBranchFile}
                onFileSelect={onBranchFileSelect}
                onAllCommentsClick={onAllBranchCommentsClick}
                onAskAI={() => { void onBranchAskAI('ask'); }}
                onQueueTask={() => { void onBranchAskAI('task'); }}
                baseMode={baseMode}
                onBaseModeChange={onBaseModeChange}
                switcher={switcher}
            />
        );
    }

    if (view?.type === 'working-tree-all') {
        return (
            <WorkingTreeAllFilesDiff
                workspaceId={workspaceId}
                attachmentDestinationId={attachmentDestinationId}
                repoRoot={repoRoot}
                onFileMissing={onWorkingTreeFileMissing}
                onDirtyChange={onDetailDirtyChange}
                onRegisterSave={onDetailRegisterSave}
                onSaved={onWorkingTreeFileSaved}
                filePath={view.filePath}
                stage={view.stage}
                initialHunkTarget={hunkTarget}
                onNavigateToFile={onNavigateToWorkingTreeFile}
                refreshKey={workingChangesRefreshKey}
                switcher={switcher}
            />
        );
    }

    if (view?.type === 'working-tree-comments') {
        return <WorkingTreeAllComments workspaceId={workspaceId} attachmentDestinationId={attachmentDestinationId} />;
    }

    if (view?.type === 'branch-range-comments') {
        return (
            <BranchRangeAllComments
                workspaceId={workspaceId}
                attachmentDestinationId={attachmentDestinationId}
                branchLabel={branchRangeData!.branchName || branchRangeData!.headRef}
            />
        );
    }

    if (view?.type === 'multi-commit') {
        return (
            <div className="flex flex-col h-full p-4 gap-3" data-testid="git-multi-commit-panel">
                <div className="text-sm font-semibold text-[#1e1e1e] dark:text-[#ccc]">
                    {view.commits.length} commits selected
                </div>
                <div className="flex flex-col gap-1 overflow-y-auto">
                    {view.commits.map(c => (
                        <div key={c.hash} className="flex items-center gap-2 text-xs py-1 border-b border-[#e0e0e0] dark:border-[#3c3c3c]">
                            <span className="font-mono text-[#0078d4] dark:text-[#3794ff] flex-shrink-0">{c.shortHash}</span>
                            <span className="text-[#1e1e1e] dark:text-[#ccc] truncate">{c.subject}</span>
                        </div>
                    ))}
                </div>
            </div>
        );
    }

    return (
        <div className="flex-1 flex items-center justify-center text-sm text-[#848484]" data-testid="git-detail-empty">
            Select a commit to view details
        </div>
    );
}

/** The branch-range and working-tree entries the commit switcher offers. */
function pickerViews(
    branchRangeData: BranchRangeInfo | null,
    onSelectBranchRange: (() => void) | undefined,
    onSelectWorkingChanges: (() => void) | undefined,
    workingChangesDetail: ReactNode,
): CommitPickerView[] {
    const views: CommitPickerView[] = [];
    if (branchRangeData && onSelectBranchRange) {
        const count = branchRangeData.commitCount;
        views.push({
            id: 'branch-range', label: 'Branch changes', onSelect: onSelectBranchRange,
            detail: `${count} ${count === 1 ? 'commit' : 'commits'} vs ${branchRangeData.baseRef}`,
        });
    }
    if (onSelectWorkingChanges) views.push({
        id: 'working-changes', label: 'Uncommitted changes', onSelect: onSelectWorkingChanges, detail: workingChangesDetail,
    });
    return views;
}

/** Only workspace/commit changes replace the host and its conversation. */
function CommitReviewDetail({ workspaceId, attachmentDestinationId, hash, commit, filePath,
    hunkTarget, onNavigateToCommitFile, onCommitClassified, commitPicker }: {
    workspaceId: string;
    attachmentDestinationId?: string;
    hash: string;
    commit?: GitCommitItem;
    filePath?: string;
    hunkTarget?: HunkTarget;
    onNavigateToCommitFile: RepoGitDetailPaneProps['onNavigateToCommitFile'];
    onCommitClassified: RepoGitDetailPaneProps['onCommitClassified'];
    commitPicker?: CommitDetailProps['commitPicker'];
}) {
    const chat = useCommitChatPresentation({ workspaceId, commitHash: hash });
    return <div className="relative flex h-full min-h-0 flex-1">
        <div className="flex min-w-0 flex-1 flex-col">
            <CommitDetail
                workspaceId={workspaceId} attachmentDestinationId={attachmentDestinationId}
                hash={hash} commit={commit} reviewChat={chat} onClassified={onCommitClassified}
                scrollToFilePath={filePath}
                onNavigateToFile={(path, target) => onNavigateToCommitFile(hash, path, target)}
                initialHunkTarget={hunkTarget}
                commitPicker={commitPicker}
            />
        </div>
        <CommitReviewChat workspaceId={workspaceId} sourceSelectionId={attachmentDestinationId} hash={hash} commitMessage={commit?.subject} chat={chat} />
    </div>;
}
