import type { ReactNode } from 'react';
import { ChatDetail } from '../../chat/ChatDetail';
import { ChatPreferencesProvider } from '../../../contexts/ChatPreferencesContext';
import { InitialChatComposer } from '../../chat/NewChatArea';
import type { InitialChatComposerSubmission } from '../../chat/NewChatArea';
import type { ReviewChatComposerSendOptions } from '../../../shared/reviewChatRequest';
import { getReviewChatTargetStorageId, type ReviewChatTarget } from '../commits/commitChatPlacement';
import { tr } from '../../../../i18n';

/** The chat a review target is bound to, and what can be done with it. */
export interface ReviewChatBinding {
    taskId: string | null;
    loading: boolean;
    error: string | null;
    createChat: (prompt: string, options?: ReviewChatComposerSendOptions) => Promise<string | null>;
    /** Absent where the chat cannot be started over. */
    startFreshChat?: () => Promise<boolean>;
    startingFresh?: boolean;
}

export interface ReviewChatPanelProps {
    workspaceId: string;
    sourceSelectionId?: string;
    newChatSeedDestinationId?: string;
    /** What the chat is about; its unsent message is kept per target. */
    target: ReviewChatTarget;
    binding: ReviewChatBinding;
    /** Header while no chat is bound yet: ChatDetail has its own. */
    header: { title: string; badge: string; extra?: ReactNode };
    hideEmptyHeader?: boolean;
    composer: { heroTitle: string; heroDescription: string; placeholder: string; sourceLabel: string };
    chatTitle: string;
    testIdPrefix: string;
    onClose: () => void;
}

/** AI chat about a commit or a pull request: a composer until a chat is bound, then that chat. */
export function ReviewChatPanel({
    workspaceId, sourceSelectionId, newChatSeedDestinationId, target, binding, header, hideEmptyHeader = false,
    composer, chatTitle, testIdPrefix, onClose,
}: ReviewChatPanelProps) {
    const { taskId, loading, error, createChat, startFreshChat, startingFresh } = binding;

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
        <div className="flex flex-col bg-[#f8f8f8] dark:bg-page-dark overflow-hidden h-full w-full"
             data-testid={`${testIdPrefix}-panel`}>

            {!hideEmptyHeader && !taskId && (
                <div className="flex items-center justify-between px-3 py-2 border-b border-line dark:border-line-dark">
                    <div className="flex items-center gap-2">
                        <span className="text-xs font-semibold text-ink dark:text-ink-dark">{header.title}</span>
                        <span className="font-mono text-[10px] px-1.5 py-0.5 rounded bg-hover dark:bg-[#333] text-blue-600 dark:text-blue-400">
                            {header.badge}
                        </span>
                        {header.extra}
                    </div>
                    <button onClick={onClose} className="text-xs px-1 text-ink-faint hover:text-ink dark:hover:text-white"
                            data-testid={`${testIdPrefix}-close-btn`} title={tr('common.close')}>✕</button>
                </div>
            )}

            {loading && (
                <div className="flex-1 flex items-center justify-center">
                    <div className="text-sm text-ink-faint">{tr('common.loadingDots')}</div>
                </div>
            )}

            {error && !loading && !taskId && (
                <div className="flex-1 flex items-center justify-center">
                    <div className="text-sm text-danger-bright">{error}</div>
                </div>
            )}

            {error && !loading && taskId && (
                <div
                    className="border-b border-red-200 bg-red-50 px-3 py-2 text-[11px] leading-snug text-red-700 dark:border-red-900/70 dark:bg-red-900/20 dark:text-red-200"
                    data-testid={`${testIdPrefix}-error-banner`}
                >
                    {error}
                </div>
            )}

            {!taskId && !loading && !error && (
                <div className="min-h-0 flex-1">
                    <InitialChatComposer
                        sourceSelectionId={sourceSelectionId}
                        newChatSeedDestinationId={newChatSeedDestinationId}
                        workspaceId={workspaceId}
                        onSubmit={handleComposerSubmit}
                        {...composer}
                        testIdPrefix={testIdPrefix}
                        draftKey={`review-chat:${getReviewChatTargetStorageId(target)}`}
                        enableRalphDirectGoal={false}
                        settingsLayout="compact"
                    />
                </div>
            )}

            {taskId && !loading && (
                <ChatPreferencesProvider workspaceId={workspaceId}>
                    <ChatDetail
                        sourceSelectionId={sourceSelectionId}
                        taskId={taskId}
                        workspaceId={workspaceId}
                        variant="floating"
                        standalone
                        title={chatTitle}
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
