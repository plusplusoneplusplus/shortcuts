import type { ChatRpc } from '../../api/chatRpc';

/**
 * Stop the chat over ChatService. StopChat answers with the text of the
 * messages the user had queued, which Stop dropped (messages CoC queued itself
 * stay queued); returns that text, oldest first.
 */
export async function stopChatAndCollectRestored(rpc: Pick<ChatRpc, 'stopChat'>, chatId: string): Promise<string[]> {
    return [...(await rpc.stopChat({ id: chatId })).restoredMessages];
}

/**
 * Stop drops messages still queued for a chat. Their text is the user's work,
 * so it goes back into the composer: after any draft already there, oldest
 * first, one blank line apart.
 */
export function composerTextAfterStop(draft: string, restored: readonly string[], unconfirmedSend?: string): string {
    const messages = restored.map(text => text.trim());
    // Stop can restore a queued send before SendMessage acknowledges it. That
    // text is still in the composer; remove just its one duplicate from Stop.
    if (unconfirmedSend?.trim() === draft.trim()) {
        const index = messages.indexOf(draft.trim());
        if (index !== -1) messages.splice(index, 1);
    }
    return [draft.trim(), ...messages].filter(Boolean).join('\n\n');
}

/** Toast shown when Stop put queued messages back in the composer. */
export function stopRestoreNotice(count: number): string {
    return count === 1
        ? 'Stopped. Your queued message is back in the message box.'
        : `Stopped. Your ${count} queued messages are back in the message box.`;
}
