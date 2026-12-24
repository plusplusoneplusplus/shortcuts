/**
 * How a chat that stopped gets going again: re-running a failed task in a new chat, waiting out a
 * usage limit or a server restart, and moving an out-of-quota orchestrator to another provider.
 */

import { useCallback, useState } from 'react';
import { plainChatFailure, readPendingRestartResume, readUsageLimitRetryState, usageLimitWaitAt } from '@plusplusoneplusplus/coc-shared/coc';
import { chatRpc } from '../../../api/chatRpc';
import { chatTargetForClient, retryUsageLimitNow } from '../../../api/chatUpdates';
import type { CocClient } from '../../../api/coc-client';
import { getSpaCocClientErrorMessage } from '../../../api/cocClient';
import { useQueue } from '../../../contexts/QueueContext';
import { retryQueueTask } from '../../../queue/queueRpc';
import type { ClientConversationTurn } from '../../../types/dashboard';
import { isConcreteChatProvider, type ConcreteChatProvider } from '../../../utils/providerSelection';
import { toQueueProcessId } from '../../../utils/queue-process-id';
import { isQuotaFailure } from '../../../utils/quotaFailure';
import { getProviderLabel, type ChatProvider } from '../ProviderBadge';
import { providerSwitchResendPrompt } from '../providerSwitchResend';
import { RestartResumeBanner } from '../RestartResumeBanner';
import { RestartWithProviderButton } from '../RestartWithProviderButton';
import { UsageLimitRetryBanner } from '../UsageLimitRetryBanner';
import type { useSendMessage } from './useSendMessage';
import { tr } from '../../../../i18n';

export interface ChatRestartOptions {
    client: CocClient;
    processId: string;
    bareTaskId: string;
    workspaceId?: string;
    sourceSelectionId?: string;
    /** The server that owns the chat; undefined for this page's own. */
    owningServerBaseUrl?: string;
    standalone: boolean;
    readOnly: boolean;
    sending: boolean;
    turns: ClientConversationTurn[];
    effectiveStatus: string | undefined;
    processDetails: any;
    metadataProcess: any;
    conversationProvider: ChatProvider;
    canRetryFailedTask: boolean;
    /** Whether this chat may move to another provider right now. */
    canSwitchOrchestratorProvider: boolean;
    setPendingProvider: (provider: ConcreteChatProvider | null) => void;
    sendFollowUp: ReturnType<typeof useSendMessage>['sendFollowUp'];
    setError: (message: string | null) => void;
    onOpenProcess?: (processId: string) => void;
}

export function useChatRestart({
    client, processId, bareTaskId, workspaceId, sourceSelectionId, owningServerBaseUrl, standalone, readOnly, sending, turns,
    effectiveStatus, processDetails, metadataProcess, conversationProvider, canRetryFailedTask, canSwitchOrchestratorProvider,
    setPendingProvider, sendFollowUp, setError, onOpenProcess,
}: ChatRestartOptions) {
    const { dispatch: queueDispatch } = useQueue();
    const [retryingTask, setRetryingTask] = useState(false);
    const openChatProcess = useCallback((targetProcessId: string) => {
        if (onOpenProcess) {
            onOpenProcess(targetProcessId);
            return;
        }
        if (!standalone) {
            queueDispatch({ type: 'SELECT_QUEUE_TASK', id: targetProcessId, repoId: sourceSelectionId ?? workspaceId });
        }
        if (workspaceId) {
            location.hash = '#repos/' + encodeURIComponent(sourceSelectionId ?? workspaceId) + '/activity/' + encodeURIComponent(targetProcessId);
        }
    }, [standalone, workspaceId, sourceSelectionId, onOpenProcess, queueDispatch]);

    // Re-run a failed task from its original payload in a new chat, optionally
    // on another provider. Enqueues a fresh copy server-side and navigates to it.
    const handleRetryTask = useCallback(async (provider?: ConcreteChatProvider) => {
        if (retryingTask) return;
        setRetryingTask(true);
        try {
            const res = await retryQueueTask(client, bareTaskId, provider || undefined);
            const newId = res?.task?.id;
            if (newId) {
                openChatProcess(toQueueProcessId(String(newId)));
            }
        } catch (err) {
            setError(getSpaCocClientErrorMessage(err, tr('chat.failedToRetryTask')));
        } finally {
            setRetryingTask(false);
        }
    }, [retryingTask, bareTaskId, client, openChatProcess]);
    const handleRetrySameTask = useCallback(() => { void handleRetryTask(); }, [handleRetryTask]);

    // User follow-ups after the first message; a restart re-sends only the first.
    const laterUserMessageCount = Math.max(0, turns.filter(t => t.role === 'user' && !t.deletedAt).length - 1);
    const restartButton = (
        <RestartWithProviderButton
            currentProvider={conversationProvider}
            error={plainChatFailure(processDetails?.error) ?? null}
            restartWithAuto={conversationProvider === 'copilot' && typeof processDetails?.unavailableModel === 'string'}
            laterMessageCount={laterUserMessageCount}
            baseUrl={owningServerBaseUrl}
            quotaTarget={owningServerBaseUrl ?? workspaceId}
            busy={retryingTask}
            onRestart={(provider) => { void handleRetryTask(provider); }}
        />
    );
    const restartAction = canRetryFailedTask ? restartButton : undefined;

    const usageLimitRetry = readUsageLimitRetryState(metadataProcess?.metadata as Record<string, unknown> | undefined);
    // A known retry time: the banner stands in for the error text, the partial notice and the red box.
    const waitingOnUsageLimit = !readOnly && !!usageLimitWaitAt(effectiveStatus, usageLimitRetry);
    const usageLimitRetryBanner = usageLimitRetry && !readOnly ? (
        <UsageLimitRetryBanner
            state={usageLimitRetry}
            actions={waitingOnUsageLimit && canRetryFailedTask ? restartButton : undefined}
            onRetryNow={() => retryUsageLimitNow(processId, chatTargetForClient(client))}
            onCancel={() => chatRpc(client).updateChat({ chat: { id: processId }, updateMask: { paths: ['usage_limit'] } })}
        />
    ) : null;

    // Orchestrator out of quota: continue the same conversation on another provider (behind the follow-up provider
    // switching flag). The failed turn is already in the transcript the new provider receives, so the resend is a
    // short continue prompt rather than a duplicate of the user's message.
    const orchestratorQuotaHit = !!usageLimitRetry
        || (effectiveStatus === 'failed' && isQuotaFailure(processDetails?.error ?? null));
    const orchestratorSwitchBanner = canSwitchOrchestratorProvider && orchestratorQuotaHit && !readOnly ? (
        <div className="mt-2" data-testid="orchestrator-provider-switch">
            <RestartWithProviderButton
                variant="switch"
                currentProvider={conversationProvider}
                error={processDetails?.error ?? 'usage limit'}
                laterMessageCount={0}
                baseUrl={owningServerBaseUrl}
                quotaTarget={owningServerBaseUrl ?? workspaceId}
                busy={sending}
                onRestart={(provider) => {
                    setPendingProvider(null);
                    void sendFollowUp(providerSwitchResendPrompt(conversationProvider), 'enqueue', {
                        includeComposerContext: false,
                        providerOverride: provider,
                    });
                }}
            />
        </div>
    ) : null;

    const restartResume = readPendingRestartResume(metadataProcess?.metadata as Record<string, unknown> | undefined, effectiveStatus);
    const restartResumeBanner = restartResume && !readOnly ? (
        <RestartResumeBanner
            state={restartResume}
            onResumeNow={() => chatRpc(client).retryNow({ chatId: processId })}
            onCancel={() => chatRpc(client).updateChat({ chat: { id: processId }, updateMask: { paths: ['restart_resume'] } })}
        />
    ) : null;

    const restartedAs = metadataProcess?.metadata?.restartedAs as { processId?: string; provider?: string } | undefined;
    const restartedFrom = metadataProcess?.metadata?.restartedFrom as string | undefined;
    const restartLinks = (restartedAs?.processId || restartedFrom) ? (
        <div className="flex flex-wrap gap-3 text-xs" data-testid="restart-links">
            {restartedFrom && (
                <button
                    type="button"
                    className="text-[#5b4bdb] hover:underline"
                    onClick={() => openChatProcess(restartedFrom)}
                    data-testid="restarted-from-link"
                >
                    {tr('chat.restartedFromPreviousChat')}
                </button>
            )}
            {restartedAs?.processId && (
                <button
                    type="button"
                    className="text-[#5b4bdb] hover:underline"
                    onClick={() => openChatProcess(restartedAs.processId!)}
                    data-testid="restarted-as-link"
                >
                    {isConcreteChatProvider(restartedAs.provider)
                        ? tr('chat.restartedOnProvider', { provider: getProviderLabel(restartedAs.provider) })
                        : tr('chat.restartedInANewChat')}
                </button>
            )}
        </div>
    ) : null;

    // Notice shown when a terminal task has no resumable session. For *failed* tasks (e.g. the first message failed
    // before a session existed), offer a one-click retry that re-runs the task from its original payload.
    const noSessionNotice = (
        <div className="border-t border-[#e0e0e0] dark:border-[#3c3c3c] p-3">
            <div className="text-[#848484] text-sm text-center">
                {effectiveStatus === 'failed'
                    ? tr('chat.thisTaskFailedBeforeAChat')
                    : tr('chat.followUpChatIsNotAvailable')}
            </div>
            {effectiveStatus === 'failed' && (
                <div className="mt-2 flex justify-center">
                    {restartButton}
                </div>
            )}
        </div>
    );

    return {
        retryingTask,
        /** Re-runs the failed task on its own provider; undefined when there is nothing to re-run. */
        onRetryTask: canRetryFailedTask ? handleRetrySameTask : undefined,
        restartAction,
        waitingOnUsageLimit,
        /** Banners and links under the conversation; undefined for none. */
        restartNotices: usageLimitRetryBanner || orchestratorSwitchBanner || restartResumeBanner || restartLinks
            ? <>{usageLimitRetryBanner}{orchestratorSwitchBanner}{restartResumeBanner}{restartLinks}</> : undefined,
        noSessionNotice,
    };
}
