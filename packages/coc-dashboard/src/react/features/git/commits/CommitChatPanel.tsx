import { useEffect } from 'react';
import type { MutableRefObject } from 'react';
import { useCommitChatBinding } from '../hooks/useCommitChatBinding';
import { ChatDetail } from '../../chat/ChatDetail';
import { ChatPreferencesProvider } from '../../../contexts/ChatPreferencesContext';
import { InitialChatComposer } from '../../chat/NewChatArea';
import type { InitialChatComposerSubmission } from '../../chat/NewChatArea';
import { getReviewChatTargetStorageId } from './commitChatPlacement';
import { tr } from '../../../../i18n';

/** Rebinds this commit to an existing conversation. Resolves false on failure. */
export type BindExistingChatFn = (processIdOrTaskId: string) => Promise<boolean>;

export interface CommitChatPanelProps {
    workspaceId: string;
    sourceSelectionId?: string;
    newChatSeedDestinationId?: string;
    commitHash: string;
    commitMessage?: string;
    onClose: () => void;
    hideEmptyHeader?: boolean;
    /**
     * Filled with this panel's rebind action while mounted, so the surrounding lens frame can own the drop target
     * without a second binding hook (which would fetch twice and swap only its own copy of the state).
     */
    bindExistingChatRef?: MutableRefObject<BindExistingChatFn | null>;
}

export function CommitChatPanel({ workspaceId, sourceSelectionId, newChatSeedDestinationId, commitHash, commitMessage, onClose, hideEmptyHeader = false, bindExistingChatRef }: CommitChatPanelProps) {
    const { taskId, loading, error, createChat, startFreshChat, startingFresh, bindExistingChat } = useCommitChatBinding({ workspaceId, commitHash, commitMessage });

    useEffect(() => {
        if (!bindExistingChatRef) return;
        bindExistingChatRef.current = bindExistingChat;
        return () => { bindExistingChatRef.current = null; };
    }, [bindExistingChatRef, bindExistingChat]);

    const draftKey = `review-chat:${getReviewChatTargetStorageId({ type: 'commit', workspaceId, commitHash })}`;
    const commitLabel = commitHash.slice(0, 7);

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

    return (
        <div className="flex flex-col bg-[#f8f8f8] dark:bg-[#1e1e1e] overflow-hidden h-full w-full"
             data-testid="commit-chat-panel">

            {/* Header — only shown in empty/loading state. ChatDetail has its own header. */}
            {!hideEmptyHeader && !taskId && (
                <div className="flex items-center justify-between px-3 py-2 border-b border-[#e0e0e0] dark:border-[#3c3c3c]">
                    <div className="flex items-center gap-2">
                        <span className="text-xs font-semibold text-[#1e1e1e] dark:text-[#cccccc]">{tr('git.commitChat')}</span>
                        <span className="font-mono text-[10px] px-1.5 py-0.5 rounded bg-[#e8e8e8] dark:bg-[#333] text-blue-600 dark:text-blue-400">
                            {commitHash.slice(0, 7)}
                        </span>
                    </div>
                    <button onClick={onClose} className="text-xs px-1 text-[#848484] hover:text-[#1e1e1e] dark:hover:text-white"
                            data-testid="commit-chat-close-btn" title={tr('common.close')}>✕</button>
                </div>
            )}

            {/* Loading state */}
            {loading && (
                <div className="flex-1 flex items-center justify-center">
                    <div className="text-sm text-[#848484]">{tr('common.loadingDots')}</div>
                </div>
            )}

            {/* Error state */}
            {error && !loading && !taskId && (
                <div className="flex-1 flex items-center justify-center">
                    <div className="text-sm text-[#f14c4c]">{error}</div>
                </div>
            )}

            {error && !loading && taskId && (
                <div
                    className="border-b border-red-200 bg-red-50 px-3 py-2 text-[11px] leading-snug text-red-700 dark:border-red-900/70 dark:bg-red-900/20 dark:text-red-200"
                    data-testid="commit-chat-error-banner"
                >
                    {error}
                </div>
            )}

            {/* Empty state — no chat yet */}
            {!taskId && !loading && !error && (
                <div className="min-h-0 flex-1">
                    <InitialChatComposer
                        sourceSelectionId={sourceSelectionId}
                        newChatSeedDestinationId={newChatSeedDestinationId}
                        workspaceId={workspaceId}
                        onSubmit={handleComposerSubmit}
                        heroTitle={tr('git.chatAboutThisCommit')}
                        heroDescription={`${commitLabel}${commitMessage ? ` · ${commitMessage}` : ''}`}
                        placeholder={tr('git.askAboutThisCommitOrType')}
                        testIdPrefix="commit-chat"
                        draftKey={draftKey}
                        sourceLabel={tr('git.commitChatComposer')}
                        enableRalphDirectGoal={false}
                        settingsLayout="compact"
                    />
                </div>
            )}

            {/* Active chat — delegate entirely to ChatDetail */}
            {taskId && !loading && (
                <ChatPreferencesProvider workspaceId={workspaceId}>
                    <ChatDetail
                        sourceSelectionId={sourceSelectionId}
                        taskId={taskId}
                        workspaceId={workspaceId}
                        variant="floating"
                        standalone
                        title={tr('git.commitChatCommitLabel', { commitLabel })}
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
