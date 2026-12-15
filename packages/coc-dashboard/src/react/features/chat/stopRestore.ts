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
export function composerTextAfterStop(draft: string, restored: readonly string[]): string {
    return [draft.trim(), ...restored.map(text => text.trim())].filter(Boolean).join('\n\n');
}

/** Toast shown when Stop put queued messages back in the composer. */
export function stopRestoreNotice(count: number): string {
    return count === 1
        ? 'Stopped. Your queued message is back in the message box.'
        : `Stopped. Your ${count} queued messages are back in the message box.`;
}
