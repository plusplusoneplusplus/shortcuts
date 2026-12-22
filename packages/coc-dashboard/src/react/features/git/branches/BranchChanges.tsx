/**
 * BranchChanges — collapsible section showing branch-range analysis data.
 *
 * Surfaces commit count, additions/deletions, and changed files for the current feature branch vs the default branch.
 * Hidden when on the default branch or when no range data is provided.
 *
 * Branch-range data is lifted to the parent (RepoGitTab) so it can be shared with GitPanelHeader.
 */

import { useState, useEffect, useCallback } from 'react';
import { getCocClientForWorkspace } from '../../../repos/cloneRegistry';
import { Spinner } from '../../../ui';
import { useFileCommentCounts } from '../hooks/useFileCommentCounts';
import { computeDiffCommentKey } from '../../../../comments/diff-comment-utils';
import { buildFileTree, compactFolders, FileTreeView, FlatFileList } from '../diff/FileTree';
import type { FileChange } from '../diff/FileTree';
import { useFilesViewMode } from '../hooks/useFilesViewMode';
import { UnifiedDiffViewer } from '../diff/UnifiedDiffViewer';
import { createGitRangeContextDragPayload, writePointerContextDragData } from '../../chat/sessionContextDrag';
import type { GitRangeBaseMode } from '@plusplusoneplusplus/coc-shared/coc';
import { gitService } from '../gitService';
import { compareBaseOf, diffPatchOf, fileChangeOf } from '../gitModels';
import { tr } from '../../../../i18n';

export interface BranchRangeInfo {
    baseSha?: string;
    headSha?: string;
    /** Exact commits returned by this comparison, independent of history pagination. */
    commits?: import('../commits/commitListTypes').GitCommitItem[];
    baseRef: string;
    headRef: string;
    commitCount: number;
    additions: number;
    deletions: number;
    mergeBase: string;
    branchName?: string;
    fileCount: number;
    /** Base mode the server actually used. */
    baseMode?: GitRangeBaseMode;
    /** True when 'upstream' was requested but the branch has no upstream. */
    baseModeFallback?: true;
}

interface BranchChangesProps {
    workspaceId: string;
    branchRangeData?: BranchRangeInfo | null;
    /** Pre-fetched file list from the parent's /git/branch-range response. When provided, the component skips its own /git/branch-range/files request. */
    initialFiles?: BranchRangeFile[];
    onDefaultBranch?: boolean;
    onFileSelect?: (filePath: string) => void;
    selectedFile?: string | null;
    onBranchContextMenu?: (e: React.MouseEvent) => void;
    /** Called when the user clicks the branch-changes section header, to show the branch range overview. */
    onBranchRangeSelect?: () => void;
    /** Dense split-workspace skin: flat row instead of a padded card, "Range" tag, shortened summary and file-count. */
    compact?: boolean;
    /** Comparison base for the range's own file/diff requests. */
    baseMode?: GitRangeBaseMode;
}

interface BranchRangeFile extends FileChange {}

export function BranchChanges({ workspaceId, branchRangeData, initialFiles, onDefaultBranch, onFileSelect, selectedFile, onBranchContextMenu, onBranchRangeSelect, compact, baseMode }: BranchChangesProps) {
    const rangeInfo = branchRangeData ?? null;
    const sessionContextPayload = rangeInfo
        ? createGitRangeContextDragPayload(rangeInfo, { activeWorkspaceId: workspaceId })
        : null;
    const [files, setFiles] = useState<BranchRangeFile[]>([]);
    const [filesLoading, setFilesLoading] = useState(false);
    const [expanded, setExpanded] = useState(false);
    const [filesError, setFilesError] = useState<string | null>(null);
    const [expandedFile, setExpandedFile] = useState<string | null>(null);
    const [fileDiff, setFileDiff] = useState<string | null>(null);
    const [fileDiffLoading, setFileDiffLoading] = useState(false);
    const [fileDiffError, setFileDiffError] = useState<string | null>(null);
    const { mode: viewMode, setMode: setViewMode } = useFilesViewMode(workspaceId);

    // Fetch active comment counts for all files in this branch range
    const commentCounts = useFileCommentCounts(workspaceId, 'branch-base', 'branch-head');
    const [fileCommentMap, setFileCommentMap] = useState<Map<string, number>>(new Map());

    // Pre-compute storageKey → count lookup keyed by filePath for render-time access
    useEffect(() => {
        if (commentCounts.size === 0 || files.length === 0) {
            setFileCommentMap(new Map());
            return;
        }
        let cancelled = false;
        const computeMap = async () => {
            const map = new Map<string, number>();
            for (const file of files) {
                const key = await computeDiffCommentKey(workspaceId, 'branch-base', 'branch-head', file.path);
                const count = commentCounts.get(key) ?? 0;
                if (count > 0) map.set(file.path, count);
            }
            if (!cancelled) setFileCommentMap(map);
        };
        void computeMap();
        return () => { cancelled = true; };
    }, [files, commentCounts, workspaceId]);

    const rangeKey = JSON.stringify([workspaceId, baseMode, rangeInfo?.baseMode,
        rangeInfo?.baseRef, rangeInfo?.headRef, rangeInfo?.baseSha, rangeInfo?.headSha, rangeInfo?.mergeBase]);
    // Background reads produce new objects even when the comparison is unchanged.
    useEffect(() => {
        setFiles([]);
        setExpanded(false);
        setFilesError(null);
        setExpandedFile(null);
        setFileDiff(null);
        setFileDiffError(null);
    }, [rangeKey]);

    useEffect(() => {
        if (!expanded || files.length > 0 || !rangeInfo) return;

        // Use pre-fetched files from parent if available — avoids a second
        // HTTP request that can produce a 404 for workspace IDs with slashes.
        if (initialFiles && initialFiles.length > 0) {
            setFiles(initialFiles);
            return;
        }

        setFilesLoading(true);
        setFilesError(null);
        gitService(getCocClientForWorkspace(workspaceId)).compare({ repoId: workspaceId, base: compareBaseOf(baseMode) })
            .then(data => {
                setFiles(data.files.map(fileChangeOf));
            })
            .catch(err => {
                setFilesError(err.message || tr('git.failedToLoadFiles'));
            })
            .finally(() => setFilesLoading(false));
    }, [expanded, files.length, rangeInfo, workspaceId, initialFiles, baseMode]);

    const toggleFileDiff = (filePath: string) => {
        if (expandedFile === filePath) {
            setExpandedFile(null);
            setFileDiff(null);
            setFileDiffError(null);
            return;
        }
        setExpandedFile(filePath);
        setFileDiff(null);
        setFileDiffError(null);
        setFileDiffLoading(true);

        gitService(getCocClientForWorkspace(workspaceId)).diff({ repoId: workspaceId, path: filePath, source: { case: 'compare', value: compareBaseOf(baseMode) } })
            .then(data => setFileDiff(diffPatchOf(data).diff))
            .catch(err => setFileDiffError(err.message || tr('git.failedToLoadDiff')))
            .finally(() => setFileDiffLoading(false));
    };

    const renderDiffContent = () => {
        if (fileDiff === null) return null;
        if (fileDiff === '') {
            return <div className="text-xs text-[#848484] italic" data-testid="branch-file-diff-empty">{tr('git.emptyDiff')}</div>;
        }

        return (
            <UnifiedDiffViewer
                diff={fileDiff}
                fileName={expandedFile ?? undefined}
                showLineNumbers
                diffSelectionDragSource={rangeInfo ? {
                    workspaceId,
                    filePath: expandedFile ?? undefined,
                    ref: { type: 'range', baseRef: rangeInfo.baseRef, headRef: rangeInfo.headRef },
                } : undefined}
                data-testid="branch-file-diff-content"
            />
        );
    };

    const handleFileClick = (filePath: string) => {
        if (onFileSelect) {
            onFileSelect(filePath);
        } else {
            toggleFileDiff(filePath);
        }
    };

    if (onDefaultBranch || !rangeInfo) return null;
    // Only a loaded range with both counts explicitly zero is empty.
    if (rangeInfo.commitCount === 0 && rangeInfo.fileCount === 0
        && !initialFiles?.length && !filesLoading && !filesError) return null;

    const baseShort = rangeInfo.baseRef.replace(/^origin\//, '');
    const branchLabel = rangeInfo.branchName || rangeInfo.headRef;
    const headShort = rangeInfo.headRef.replace(/^origin\//, '');

    return (
        <section
            className={compact
                ? 'branch-changes border-l-[3px] border-l-[#5b4bdb] dark:border-l-[#8577f5] bg-white dark:bg-[#1e1e1e] overflow-hidden'
                : 'branch-changes rounded-md border border-[#5b4bdb]/30 dark:border-[#8577f5]/35 border-l-[3px] border-l-[#5b4bdb] dark:border-l-[#8577f5] bg-white dark:bg-[#1e1e1e] overflow-hidden'}
            data-testid="branch-changes"
            aria-label={tr('git.branchChangesBranchLabel', { branchLabel })}
        >
            <button
                className={`w-full flex items-center text-left cursor-pointer transition-colors bg-[#5b4bdb]/[0.05] dark:bg-[#8577f5]/[0.08] hover:bg-[#5b4bdb]/[0.09] dark:hover:bg-[#8577f5]/[0.14] ${compact ? 'gap-1.5 px-1.5 py-0.5' : 'gap-2 px-2.5 py-1'}`}
                onClick={() => { setExpanded(prev => !prev); onBranchRangeSelect?.(); }}
                onContextMenu={(e) => { if (e.shiftKey) return; e.preventDefault(); e.stopPropagation(); onBranchContextMenu?.(e); }}
                draggable={!!sessionContextPayload}
                onDragStart={sessionContextPayload ? e => writePointerContextDragData(e.dataTransfer, sessionContextPayload) : undefined}
                data-testid="branch-changes-header"
                data-session-context-source={sessionContextPayload ? 'true' : undefined}
                data-session-context-kind={sessionContextPayload ? 'range' : undefined}
                title={sessionContextPayload ? tr('git.labelDragToAttachAsRange', { label: sessionContextPayload.label }) : undefined}
                aria-expanded={expanded}
            >
                <span className="text-[10px] text-[#848484] dark:text-[#9d9d9d] flex-shrink-0 w-3 text-center">
                    {expanded ? '▼' : '▶'}
                </span>
                <span className="flex-1 min-w-0 flex items-center gap-1.5">
                    <span
                        className="inline-flex items-center px-1.5 py-px rounded-full font-mono font-semibold uppercase tracking-[0.06em] text-[9px] leading-[1.4] text-[#5b4bdb] dark:text-[#8577f5] bg-[#eeecfc] dark:bg-[#8577f5]/15 border border-[#5b4bdb]/30 dark:border-[#8577f5]/35 whitespace-nowrap flex-shrink-0"
                        data-testid="branch-changes-badge"
                    >
                        {compact ? tr('git.range') : tr('git.branchRange')}
                    </span>
                    <span
                        className="text-[10.5px] text-[#616161] dark:text-[#999] truncate min-w-0"
                        data-testid="branch-changes-summary"
                        title={tr('git.baseShortHeadShortCountCommitsAheadAdditions', { count: rangeInfo.commitCount, baseShort, headShort, additions: rangeInfo.additions, deletions: rangeInfo.deletions })}
                    >
                        {baseShort}...{headShort}
                        {' · '}
                        {compact
                            ? rangeInfo.commitCount
                            : <>{tr('git.countCommitsAheadOfBaseShort', { count: rangeInfo.commitCount, baseShort })}</>}
                        {' · '}
                        <span className="text-[#16825d] dark:text-[#3fb950]">+{rangeInfo.additions}</span>
                        {' '}
                        <span className="text-[#d32f2f] dark:text-[#f85149]">−{rangeInfo.deletions}</span>
                    </span>
                </span>
                <span
                    className={`ml-auto inline-flex items-center justify-center rounded-full bg-white dark:bg-[#1e1e1e] border border-[#5b4bdb]/35 dark:border-[#8577f5]/40 text-[#5b4bdb] dark:text-[#8577f5] font-mono font-semibold text-[10px] tabular-nums whitespace-nowrap flex-shrink-0 ${compact ? 'px-1.5 py-0' : 'min-w-[44px] px-1.5 py-0.5'}`}
                    data-testid="branch-changes-file-count"
                    title={tr('git.fileCountFiles', { fileCount: rangeInfo.fileCount })}
                >
                    {compact ? `${rangeInfo.fileCount}f` : tr('git.fileCountFiles', { fileCount: rangeInfo.fileCount })}
                </span>
            </button>

            {expanded && (
                <div className="px-2 py-1.5 border-t border-[#e0e0e0] dark:border-[#3c3c3c]" data-testid="branch-changes-files">
                    {filesLoading ? (
                        <div className="flex items-center gap-2 text-xs text-[#848484]" data-testid="branch-changes-files-loading">
                            <Spinner size="sm" />{' '}{tr('git.loadingFiles')}
                        </div>
                    ) : filesError ? (
                        <div className="text-xs text-[#d32f2f] dark:text-[#f48771]" data-testid="branch-changes-files-error">
                            {filesError}
                        </div>
                    ) : (
                        <>
                            {viewMode === 'tree' ? (
                                <FileTreeView
                                    nodes={compactFolders(buildFileTree(files))}
                                    onFileSelectSimple={handleFileClick}
                                    selectedFilePath={selectedFile}
                                    fileCommentMap={fileCommentMap}
                                    commentBadgeTestIdPrefix="branch-file-comment-badge"
                                    fileTestIdPrefix="branch-file-row"
                                    renderFileExtra={(node) => (
                                        <>
                                            {!onFileSelect && expandedFile === node.path && (
                                                <div className="pl-6 pr-2 py-2" data-testid={`branch-file-diff-${node.path}`}>
                                                    {fileDiffLoading ? (
                                                        <div className="flex items-center gap-2 text-xs text-[#848484]">
                                                            <Spinner size="sm" />{' '}{tr('git.loadingDiff')}
                                                        </div>
                                                    ) : fileDiffError ? (
                                                        <div className="text-xs text-[#d32f2f] dark:text-[#f48771]">
                                                            {tr('git.failedToLoadDiff')}
                                                        </div>
                                                    ) : (
                                                        renderDiffContent()
                                                    )}
                                                </div>
                                            )}
                                        </>
                                    )}
                                />
                            ) : (
                                <FlatFileList
                                    files={files}
                                    onFileSelect={handleFileClick}
                                    selectedFilePath={selectedFile}
                                    fileCommentMap={fileCommentMap}
                                    commentBadgeTestIdPrefix="branch-file-comment-badge"
                                    fileTestIdPrefix="branch-file-row"
                                    renderFileExtra={(file) => (
                                        <>
                                            {!onFileSelect && expandedFile === file.path && (
                                                <div className="pl-6 pr-2 py-2" data-testid={`branch-file-diff-${file.path}`}>
                                                    {fileDiffLoading ? (
                                                        <div className="flex items-center gap-2 text-xs text-[#848484]">
                                                            <Spinner size="sm" />{' '}{tr('git.loadingDiff')}
                                                        </div>
                                                    ) : fileDiffError ? (
                                                        <div className="text-xs text-[#d32f2f] dark:text-[#f48771]">
                                                            {tr('git.failedToLoadDiff')}
                                                        </div>
                                                    ) : (
                                                        renderDiffContent()
                                                    )}
                                                </div>
                                            )}
                                        </>
                                    )}
                                />
                            )}
                        </>
                    )}
                </div>
            )}
        </section>
    );
}
