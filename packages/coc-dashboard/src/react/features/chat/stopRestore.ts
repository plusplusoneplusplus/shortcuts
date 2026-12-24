import type { ChatRpc } from '../../api/chatRpc';
import { tr } from '../../../i18n';

/** Stop the chat over ChatService. */
export async function stopChatAndCollectRestored(rpc: Pick<ChatRpc, 'stopChat'>, chatId: string) {
    const result = await rpc.stopChat({ id: chatId });
    return { restoredMessages: [...result.restoredMessages], chat: result.chat };
}

/**
 * Stop drops messages still queued for a chat. Their text is the user's work, so it goes back into the composer:
 * after any draft already there, oldest first, one blank line apart.
 */
export function composerTextAfterStop(draft: string, restored: readonly string[]): string {
    return [draft.trim(), ...restored.map(text => text.trim())].filter(Boolean).join('\n\n');
}

/** Toast shown when Stop put queued messages back in the composer. */
export function stopRestoreNotice(count: number): string {
    return count === 1
        ? tr('chat.stoppedYourQueuedMessageIsBack')
        : tr('chat.stoppedYourCountQueuedMessagesAre', { count });
}
