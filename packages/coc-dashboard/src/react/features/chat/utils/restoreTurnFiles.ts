import type { AttachedFileBlock } from '@plusplusoneplusplus/coc-shared/chat/visible-prompt-text';
import { chatRpc } from '../../../api/chatRpc';
import type { CocClient } from '../../../api/coc-client';
import { getAttachmentCategory, type ChatAttachment } from '../../../types/attachments';

export async function restoreTurnFiles(
    client: CocClient, chatId: string, turnIndex: number, imageCount: number, files: AttachedFileBlock[],
): Promise<ChatAttachment[]> {
    return Promise.all(files.map(async (file, index) => {
        const { attachment } = await chatRpc(client).getAttachment({
            chatId, messageId: `t${turnIndex}`, attachmentId: `a${imageCount + index + 1}`,
        });
        if (!attachment || (file.size >= 0 && attachment.data.length !== file.size)) throw new Error('Attachment unavailable');
        let binary = '';
        for (let offset = 0; offset < attachment.data.length; offset += 8192) {
            binary += String.fromCharCode(...attachment.data.subarray(offset, offset + 8192));
        }
        const mimeType = file.type || 'text/plain';
        return {
            id: crypto.randomUUID(), name: file.name, mimeType, size: attachment.data.length,
            dataUrl: `data:${mimeType};base64,${btoa(binary)}`,
            category: getAttachmentCategory(mimeType, file.name),
        };
    }));
}
