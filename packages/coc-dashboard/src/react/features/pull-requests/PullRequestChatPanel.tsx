/**
 * PullRequestChatPanel — side-by-side AI chat for a pull request.
 *
 * Mirrors `CommitChatPanel`: binds a PR to a chat task, then delegates to the standard `ChatDetail` surface once the
 * chat exists. This reuses the same Ask-AI machinery that powers commit chat instead of relying on deterministic mock
 * fixtures.
 */

import { usePullRequestChatBinding } from './hooks/usePullRequestChatBinding';
import { ChatDetail } from '../chat/ChatDetail';
import { ChatPreferencesProvider } from '../../contexts/ChatPreferencesContext';
import { InitialChatComposer } from '../chat/NewChatArea';
import type { InitialChatComposerSubmission } from '../chat/NewChatArea';
import { getReviewChatTargetStorageId } from '../git/commits/commitChatPlacement';
import { tr } from '../../../i18n';

export interface PullRequestChatPanelProps {
    workspaceId: string;
    /** Remote URL used to resolve the origin-scoped PR chat binding. */
    remoteUrl?: string | null;
    /** Stringified PR identifier — stable per provider (GitHub PR number, ADO PR ID). */
    prId: string;
    prNumber?: number;
    prTitle?: string;
    /** Repo identifier the PR belongs to (typically equal to workspaceId). */
    repoId?: string;
    onClose: () => void;
    hideEmptyHeader?: boolean;
}

export function PullRequestChatPanel({
    workspaceId,
    remoteUrl,
    prId,
    prNumber,
    prTitle,
    repoId,
    onClose,
    hideEmptyHeader = false,
}: PullRequestChatPanelProps) {
    const { taskId, loading, error, createChat, startFreshChat, startingFresh } = usePullRequestChatBinding({
        workspaceId,
        remoteUrl,
        prId,
        prNumber,
        prTitle,
        repoId,
    });

    const draftKey = `review-chat:${getReviewChatTargetStorageId({
        type: 'pr',
        workspaceId,
        repoId,
        prId,
    })}`;

    const handleComposerSubmit = async (submission: InitialChatComposerSubmission) => createChat(submission.prompt, {
        mode: submission.mode,
        context: submission.context,
        attachments: submission.attachments,
        provider: submission.provider,
        model: submission.model,
        reasoningEffort: submission.reasoningEffort,
        chatStyle: submission.chatStyle,
        config: submission.config,
        workingDirectory: submission.workingDirectory,
    });

    const prLabel = prNumber != null ? `#${prNumber}` : prId;

    return (
        <div
            className="flex flex-col bg-[#f8f8f8] dark:bg-page-dark overflow-hidden h-full w-full"
            data-testid="pr-chat-panel"
        >
            {/* Header — only shown in empty/loading state. ChatDetail has its own header. */}
            {!hideEmptyHeader && !taskId && (
                <div className="flex items-center justify-between px-3 py-2 border-b border-line dark:border-line-dark">
                    <div className="flex items-center gap-2">
                        <span className="text-xs font-semibold text-ink dark:text-ink-dark">{tr('pullRequests.prChat')}</span>
                        <span className="font-mono text-[10px] px-1.5 py-0.5 rounded bg-hover dark:bg-[#333] text-blue-600 dark:text-blue-400">
                            {prLabel}
                        </span>
                    </div>
                    <button
                        onClick={onClose}
                        className="text-xs px-1 text-ink-faint hover:text-ink dark:hover:text-white"
                        data-testid="pr-chat-close-btn"
                        title={tr('common.close')}
                    >
                        ✕
                    </button>
                </div>
            )}

            {/* Loading state */}
            {loading && (
                <div className="flex-1 flex items-center justify-center">
                    <div className="text-sm text-ink-faint">{tr('common.loadingDots')}</div>
                </div>
            )}

            {/* Error state */}
            {error && !loading && !taskId && (
                <div className="flex-1 flex items-center justify-center">
                    <div className="text-sm text-danger-bright">{error}</div>
                </div>
            )}

            {error && !loading && taskId && (
                <div
                    className="border-b border-red-200 bg-red-50 px-3 py-2 text-[11px] leading-snug text-red-700 dark:border-red-900/70 dark:bg-red-900/20 dark:text-red-200"
                    data-testid="pr-chat-error-banner"
                >
                    {error}
                </div>
            )}

            {/* Empty state — no chat yet */}
            {!taskId && !loading && !error && (
                <div className="min-h-0 flex-1">
                    <InitialChatComposer
                        workspaceId={workspaceId}
                        onSubmit={handleComposerSubmit}
                        heroTitle={tr('pullRequests.chatAboutThisPr')}
                        heroDescription={`${prLabel}${prTitle ? ` · ${prTitle}` : ''}`}
                        placeholder={tr('pullRequests.askAboutThisPullRequestOr')}
                        testIdPrefix="pr-chat"
                        draftKey={draftKey}
                        sourceLabel={tr('pullRequests.prChatComposer')}
                        enableRalphDirectGoal={false}
                        settingsLayout="compact"
                    />
                </div>
            )}

            {/* Active chat — delegate entirely to ChatDetail */}
            {taskId && !loading && (
                <ChatPreferencesProvider workspaceId={workspaceId}>
                    <ChatDetail
                        taskId={taskId}
                        workspaceId={workspaceId}
                        variant="floating"
                        standalone
                        title={tr('pullRequests.prChatPrLabel', { prLabel })}
                        hideModeSelector
                        onBack={onClose}
                        onStartFreshSameContext={startFreshChat}
                        startingFreshSameContext={startingFresh}
                    />
                </ChatPreferencesProvider>
            )}
        </div>
    );
}
