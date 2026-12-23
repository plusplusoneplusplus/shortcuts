/**
 * The images a user attached to a chat, for its agent to hand to another
 * thread (`send_message` `attachments`). coc-native owns the ids and checks;
 * this reads the chat.
 */

import { isQueueProcessId, toTaskId, type ProcessStore } from '@plusplusoneplusplus/forge';
import { chatImageAttachments, type AttachmentPayload } from '@plusplusoneplusplus/coc-native';

/**
 * Wire attachments (`dataUrl` form, as the composer sends them) for the given
 * image ids of a chat, all or none.
 */
export async function resolveChatImages(
    store: ProcessStore,
    processId: string | undefined,
    ids: readonly unknown[],
): Promise<{ attachments: AttachmentPayload[] } | { error: string }> {
    if (ids.length === 0) return { attachments: [] };
    if (!processId) return { error: 'attachments need a chat to take the images from; none is known here.' };
    let proc = await store.getProcess(processId);
    if (!proc && isQueueProcessId(processId)) proc = await store.getProcess(toTaskId(processId));
    const images = (proc?.conversationTurns ?? []).flatMap(turn => turn.role === 'user' ? turn.images ?? [] : []);
    return chatImageAttachments(ids, images);
}
