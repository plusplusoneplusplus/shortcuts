/**
 * Derived follow-up state for a chat: whether the composer is usable, and
 * why not when it isn't. Pure, so `ChatDetail` and tests share one rule set.
 */

import { getSessionIdFromProcess } from './conversation/ConversationMetadataPopover';
import type { QueuedMessage } from '../../utils/chatUtils';

export interface FollowUpAvailabilityInput {
    effectiveStatus: string | undefined;
    // Loosely typed process records, as `ChatDetail` holds them.
    processDetails: any;
    task: any;
    loading: boolean;
    sessionExpired: boolean;
    /**
     * Why a stopped chat can never resume, from the process or task record
     * (`getStoppedChatResumeUnavailableMessage`); null when it can.
     */
    stoppedChatResumeUnavailableError: string | null;
}

export interface FollowUpAvailability {
    isCancelling: boolean;
    isPending: boolean;
    isTerminal: boolean;
    resumeSessionId: string | null;
    savedSdkSessionId: string | null;
    /** Inline error for a stopped chat that can never be continued. */
    nonRetryableFollowUpError: string | null;
    inputDisabled: boolean;
    /**
     * Composer placeholder while input is disabled, naming the real reason:
     * a chat still loading is not an expired session. Null when enabled.
     */
    disabledPlaceholder: string | null;
    isCanonicalFork: boolean;
    /** Terminal chat with no resumable session (and no other explanation). */
    noSessionForFollowUp: boolean;
}

export function deriveFollowUpAvailability({ effectiveStatus, processDetails, task, loading, sessionExpired, stoppedChatResumeUnavailableError }: FollowUpAvailabilityInput): FollowUpAvailability {
    const isCancelling = effectiveStatus === 'cancelling';
    const isPending = effectiveStatus === 'queued';
    const isTerminal = effectiveStatus === 'completed' || effectiveStatus === 'failed' || effectiveStatus === 'cancelled';
    const resumeSessionId = getSessionIdFromProcess(processDetails) || getSessionIdFromProcess(task);
    const savedSdkSessionId = [processDetails?.sdkSessionId, task?.sdkSessionId]
        .find((value): value is string => typeof value === 'string' && value.trim().length > 0)
        ?.trim() ?? null;
    const cancelledWithoutResumeSession = effectiveStatus === 'cancelled' && processDetails !== null && !savedSdkSessionId;
    const nonRetryableFollowUpError = stoppedChatResumeUnavailableError ?? (cancelledWithoutResumeSession
        ? 'This stopped chat cannot be continued because no SDK session was saved. Start a new chat manually.'
        : null);
    const inputDisabled = loading || isPending || isCancelling || sessionExpired || !!nonRetryableFollowUpError;
    const disabledPlaceholder = loading ? 'Loading conversation...'
        : nonRetryableFollowUpError ? 'Cannot continue this stopped chat.'
            : sessionExpired ? 'Session expired.'
                : isCancelling ? 'Stopping...'
                    : isPending ? 'Waiting to start...'
                        : null;
    const isCanonicalFork = typeof processDetails?.metadata?.forkSourceId === 'string';
    const noSessionForFollowUp = isTerminal
        && effectiveStatus !== 'cancelled'
        && processDetails !== null
        && !resumeSessionId
        && !isCanonicalFork
        && !nonRetryableFollowUpError;
    return {
        isCancelling, isPending, isTerminal, resumeSessionId, savedSdkSessionId,
        nonRetryableFollowUpError, inputDisabled, disabledPlaceholder, isCanonicalFork, noSessionForFollowUp,
    };
}

/**
 * The server's queued follow-ups (`process.pendingMessages`) as composer
 * queue entries. A missing or malformed list reads as empty.
 */
export function queuedFollowUpsFromProcess(process: any): QueuedMessage[] {
    const pending = Array.isArray(process?.pendingMessages) ? process.pendingMessages : [];
    return pending.map((m: any) => ({
        id: m.id,
        content: m.content,
        status: 'queued' as const,
    }));
}
