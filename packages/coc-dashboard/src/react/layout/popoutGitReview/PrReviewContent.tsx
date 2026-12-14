/**
 * PR adapter for the pop-out review kernel.
 *
 * Loads the PR and its diff, then configures the shared toolbar, review model,
 * and layout. Unlike commit review, PR progress is persisted per
 * (originId, workspaceId, repoId, prId) and keyed by head SHA.
 */

import { useEffect, useMemo, useState } from 'react';
import { PrDescription } from '../../features/pull-requests/PrReviewSummaryPanel';
import { getPullRequestReviewSummaryText } from '../../features/pull-requests/pr-detail-summary';
import type { PullRequest } from '../../features/pull-requests/pr-utils';
import { useCloneBaseUrl } from '../../repos/cloneRouting';
import { Spinner } from '../../ui';
import { getCocClientForWorkspace } from '../../repos/cloneRegistry';
import { resolveCanonicalOriginId } from '../../repos/originScope';
import { PrChatPanel } from '../../features/git/commits/PrChatPanel';
import { ReviewChatPlacementFrame } from '../../features/git/reviewChat/ReviewChatPlacementFrame';
import { FileDiffPanel, type ReviewContentSearchTarget } from '../../features/git/diff/FileDiffPanel';
import { useReviewContentSearchController } from '../../features/git/diff/useReviewContentSearchController';
import { createPrDiffSource } from '../../features/git/diff/diffSource';
import { parseDiffFileList } from '../../features/git/diff/UnifiedDiffViewer';
import { useReviewChatPresentation } from '../../features/git/hooks/useReviewChatPresentation';
import { usePrReviewProgress } from '../../features/git/diff/usePrReviewProgress';
import { PopOutReviewLayout } from './PopOutReviewLayout';
import { PopOutReviewChatLens, PopOutReviewChatSidePanel } from './PopOutReviewChatSlot';
import { popOutDiffPanelProps, usePopOutReviewModel } from './usePopOutReviewModel';
import type { FileChange } from '../../features/git/diff/FileTree';
import type { ReviewChatTarget } from '../../features/git/commits/commitChatPlacement';
import { prReads } from '../../api/pullRequests';

export interface PrReviewContentProps {
    workspaceId: string;
    repoId: string;
    prId: string;
    originId?: string;
    attachmentDestinationId?: string;
    detailsExpanded?: boolean;
    onTitleLoaded?: (title: string) => void;
}

export function PrReviewContent({ workspaceId, repoId, prId, originId, onTitleLoaded, detailsExpanded = true, attachmentDestinationId }: PrReviewContentProps) {
    const [loading, setLoading] = useState(true);
    const [error, setError] = useState<string | null>(null);
    const [fileList, setFileList] = useState<FileChange[]>([]);
    const [prTitle, setPrTitle] = useState<string | undefined>(undefined);
    const [pr, setPr] = useState<PullRequest | null>(null);
    const [headSha, setHeadSha] = useState<string | undefined>(undefined);

    const prChatTarget = useMemo<ReviewChatTarget>(() => ({
        type: 'pr',
        workspaceId,
        repoId,
        prId,
        headSha,
    }), [workspaceId, repoId, prId, headSha]);
    const chat = useReviewChatPresentation({ target: prChatTarget });

    const progressOriginId = useMemo(
        () => originId ?? resolveCanonicalOriginId({ workspaceId }),
        [originId, workspaceId],
    );
    const progress = usePrReviewProgress(headSha, {
        persistence: { originId: progressOriginId, workspaceId, repoId, prId },
    });

    const endpoint = useCloneBaseUrl(attachmentDestinationId ?? workspaceId);
    const identity = JSON.stringify([workspaceId, attachmentDestinationId, endpoint, progressOriginId, repoId, prId, pr?.baseSha, headSha]);
    const model = usePopOutReviewModel({ files: fileList, progress, diffIdentity: identity });
    const source = useMemo(() => createPrDiffSource(workspaceId, repoId, prId, {
        originId: progressOriginId, baseSha: pr?.baseSha, headSha, files: fileList.map(file => file.path), title: prTitle,
        routingTarget: attachmentDestinationId === workspaceId ? null : attachmentDestinationId,
    }), [workspaceId, repoId, prId, progressOriginId, pr?.baseSha, headSha, fileList, prTitle, attachmentDestinationId]);
    const fetchFileContent = source.fetchFileContent;
    const controller = useReviewContentSearchController(identity, fileList.map(file => ({ id: file.path, path: file.path })),
        fetchFileContent ? file => fetchFileContent(file.path) : undefined);
    const [contentSearchTarget, setContentSearchTarget] = useState<ReviewContentSearchTarget>();
    useEffect(() => setContentSearchTarget(undefined), [controller]);
    useEffect(() => {
        setContentSearchTarget(current => current?.filePath === model.selectedFilePath ? current : undefined);
    }, [model.selectedFilePath]);
    const reviewModel = { ...model,
        handleFileSelect: (path: string) => { setContentSearchTarget(undefined); model.handleFileSelect(path); },
        handleNavigateToFile: (path: string, target: 'first' | 'last') => { setContentSearchTarget(undefined); model.handleNavigateToFile(path, target); },
        handleBack: () => { setContentSearchTarget(undefined); model.handleBack(); },
    };

    useEffect(() => {
        let cancelled = false;
        setLoading(true);
        setPr(null);
        setPrTitle(undefined);
        setHeadSha(undefined);
        setFileList([]);
        setError(null);
        const client = getCocClientForWorkspace(attachmentDestinationId === workspaceId ? null : attachmentDestinationId ?? workspaceId);

        Promise.all([
            prReads(client).getForOrigin(progressOriginId, prId, { workspaceId, repoId }) as unknown as Promise<PullRequest>,
            prReads(client).getDiffForOrigin(progressOriginId, prId, { workspaceId, repoId }),
        ])
            .then(([prData, diffText]) => {
                if (cancelled) return;
                setPr(prData);
                setPrTitle(prData.title);
                if (prData.title) onTitleLoaded?.(prData.title);
                setHeadSha(prData.headSha);
                // Parse with the same helper the inline Files tab uses so the
                // pop-out list shows real Added/Deleted/Renamed statuses.
                setFileList(parseDiffFileList(diffText));
            })
            .catch((err: Error) => { if (!cancelled) setError(err.message); })
            .finally(() => { if (!cancelled) setLoading(false); });
        return () => { cancelled = true; };
    }, [repoId, prId, progressOriginId, workspaceId, attachmentDestinationId, endpoint]);

    if (loading) {
        return (
            <div className="flex items-center justify-center flex-1 gap-2 text-xs text-[#848484]">
                <Spinner size="sm" /> Loading PR diff…
            </div>
        );
    }

    if (error) {
        return (
            <div className="flex items-center justify-center flex-1 text-xs text-[#d32f2f] dark:text-[#f48771]">
                {error}
            </div>
        );
    }

    const chatPanel = (hideEmptyHeader: boolean) => (
        <PrChatPanel
            sourceSelectionId={attachmentDestinationId}
            newChatSeedDestinationId={attachmentDestinationId ?? workspaceId}
            workspaceId={workspaceId}
            prId={prId}
            filePath={model.selectedFilePath ?? undefined}
            repoId={repoId}
            prTitle={prTitle}
            onClose={chat.closeChat}
            hideEmptyHeader={hideEmptyHeader}
        />
    );

    return (
        <div className="flex flex-col flex-1 min-h-0 min-w-0">
            {pr && detailsExpanded && (
                <div className="shrink-0 min-w-0 max-h-[35vh] overflow-auto border-b border-[#e0e0e0] dark:border-[#3c3c3c] px-4 py-2" data-testid="popout-pr-details">
                    <div className="flex flex-wrap items-center gap-2 mb-2 text-xs text-[#616161] dark:text-[#aaa]">
                        {pr.author?.displayName && <span>{pr.author.displayName}</span>}
                        {pr.sourceBranch && <span className="font-mono break-all">{pr.sourceBranch} → {pr.targetBranch}</span>}
                        {pr.url && <a href={pr.url} target="_blank" rel="noopener noreferrer" className="text-[#0078d4] hover:underline">Open in browser</a>}
                    </div>
                    <PrDescription description={getPullRequestReviewSummaryText(pr) || 'No PR description provided.'} />
                </div>
            )}
            <div className="flex items-center gap-2 border-b border-[#e0e0e0] dark:border-[#3c3c3c] bg-[#fafafa] dark:bg-[#2a2a2a] px-3 py-1.5" data-testid="pr-popout-toolbar">
                <button
                    type="button"
                    onClick={chat.toggleChat}
                    className={`inline-flex h-6 shrink-0 whitespace-nowrap items-center gap-1 rounded border px-2 text-[11px] font-medium ${
                        chat.chatOpen
                            ? 'border-blue-400 bg-blue-50 text-blue-700 dark:border-blue-500 dark:bg-blue-900/30 dark:text-blue-200'
                            : 'border-gray-300 bg-white text-gray-600 hover:bg-gray-50 dark:border-gray-600 dark:bg-gray-800 dark:text-gray-300 dark:hover:bg-gray-700'
                    }`}
                    data-testid="pr-popout-chat-toggle"
                >
                    💬 Chat
                </button>
            </div>
            <PopOutReviewLayout
                identity={identity}
                contentSearch={controller ? { controller, onOpenMatch: (file, match) => {
                    model.handleNavigateToFile(file.path, 'first');
                    setContentSearchTarget({ ...match, filePath: file.path });
                } } : undefined}
                workspaceId={workspaceId}
                files={fileList}
                model={reviewModel}
                progress={progress}
                renderDiff={filePath => (
                    <FileDiffPanel
                        key={`pr-${prId}-${filePath}`}
                        workspaceId={workspaceId}
                        attachmentDestinationId={attachmentDestinationId}
                        filePath={filePath}
                        source={source}
                        contentSearchTarget={contentSearchTarget}
                        showSourceLabel={false}
                        {...popOutDiffPanelProps(reviewModel, filePath, { progress })}
                    />
                )}
                overview={(
                    <div className="flex flex-col items-center justify-center flex-1 gap-2 text-xs text-[#848484]">
                        <span>Select a file to view its diff</span>
                        <span className="text-[10px]">{fileList.length} file{fileList.length !== 1 ? 's' : ''} changed</span>
                    </div>
                )}
                chatSidePanel={(
                    <PopOutReviewChatSidePanel
                        chat={chat}
                        containerTestId="pr-popout-chat-container"
                        framed={(
                            <ReviewChatPlacementFrame
                                title="PR Chat"
                                identifier={`#${prId}`}
                                presentation="side-panel"
                                onClose={chat.closeChat}
                                onUnpin={chat.unpinChat}
                                testIdPrefix="pr-chat"
                            >
                                {chatPanel(true)}
                            </ReviewChatPlacementFrame>
                        )}
                        plain={chatPanel(false)}
                    />
                )}
            />
            <PopOutReviewChatLens chat={chat}>
                <ReviewChatPlacementFrame
                    title="PR Chat"
                    identifier={`#${prId}`}
                    presentation="lens"
                    onClose={chat.closeChat}
                    isMinimized={chat.isMinimized}
                    onMinimize={chat.minimizeChat}
                    onRestore={chat.restoreChat}
                    onPin={chat.pinChat}
                    testIdPrefix="pr-chat"
                >
                    {chatPanel(true)}
                </ReviewChatPlacementFrame>
            </PopOutReviewChatLens>
        </div>
    );
}
