import { useCallback, useRef, useState } from 'react';
import { getSpaCocClientErrorMessage } from '../../../api/cocClient';
import { chatRpc } from '../../../api/chatRpc';
import { rewindImagesToAttachments } from '../utils/rewindImages';
import type { ChatAttachment } from '../../../types/attachments';
import { REWIND_NO_ANCHOR_TOOLTIP, resolveRewindCapability, type RewindCapability } from './rewindCapability';
import { tr } from '../../../../i18n';

// Re-exported so the rewind UI surface (hook + capability rules) has one import site.
export { REWIND_NO_ANCHOR_TOOLTIP, resolveRewindCapability };
export type { RewindCapability };

/** The client whose server holds the chat; the rewind goes over its ChatService. */
export type RewindCapableClient = Parameters<typeof chatRpc>[0];

export interface UseRewindTurnOptions {
    client: RewindCapableClient;
    processId: string | null;
    /** Restore the rewound user message's text + attachments into the composer. Called only on a successful rewind. */
    restoreComposer: (content: string, attachments: ChatAttachment[]) => void;
    /** Re-fetch the conversation after the server hard-deleted the truncated turns. */
    refreshConversation: (processId: string) => Promise<void> | void;
    /** Surface a backend rejection to the user (typically an error toast). */
    onError: (message: string) => void;
}

export interface UseRewindTurnResult {
    /** turnIndex of the user turn pending confirmation, or null when no dialog is open. */
    targetIndex: number | null;
    /** True while the destructive rewind request is in flight. */
    pending: boolean;
    /** Open the confirm dialog for a user turn. */
    requestRewind: (turnIndex: number) => void;
    /** Dismiss the confirm dialog (no-op while a request is in flight). */
    cancel: () => void;
    /** Execute the confirmed rewind. */
    confirm: () => Promise<void>;
}

/**
 * Orchestrates the "Rewind to here" action: confirm-dialog state plus the destructive truncate request and its side
 * effects.
 */
export function useRewindTurn({ client, processId, restoreComposer, refreshConversation, onError }: UseRewindTurnOptions): UseRewindTurnResult {
    const [targetIndex, setTargetIndex] = useState<number | null>(null);
    const [pending, setPending] = useState(false);
    // Synchronous in-flight latch — guards against a double-submit within a
    // single burst (the `pending` state update is async and would be stale).
    const inFlightRef = useRef(false);

    const requestRewind = useCallback((turnIndex: number) => {
        setTargetIndex(turnIndex);
    }, []);

    const cancel = useCallback(() => {
        if (!inFlightRef.current) setTargetIndex(null);
    }, []);

    const confirm = useCallback(async () => {
        if (targetIndex == null || !processId || inFlightRef.current) return;
        inFlightRef.current = true;
        setPending(true);
        try {
            const result = await chatRpc(client).deleteMessage({ chatId: processId, messageId: `t${targetIndex}` });
            restoreComposer(result.text, rewindImagesToAttachments(result.images.length > 0 ? result.images : undefined));
            await refreshConversation(processId);
            setTargetIndex(null);
        } catch (err) {
            onError(getSpaCocClientErrorMessage(err, tr('chat.failedToRewindConversation')));
            setTargetIndex(null);
        } finally {
            inFlightRef.current = false;
            setPending(false);
        }
    }, [client, processId, targetIndex, restoreComposer, refreshConversation, onError]);

    return { targetIndex, pending, requestRewind, cancel, confirm };
}
