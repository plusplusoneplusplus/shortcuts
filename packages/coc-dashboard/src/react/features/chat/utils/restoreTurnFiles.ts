import type { AttachedFileBlock } from '@plusplusoneplusplus/coc-shared/chat/visible-prompt-text';
import { chatRpc } from '../../../api/chatRpc';
import type { CocClient } from '../../../api/coc-client';
import { getAttachmentCategory, type ChatAttachment } from '../../../types/attachments';

function restoredAttachment(name: string, mimeType: string, data: Uint8Array): ChatAttachment {
    let binary = '';
    for (let offset = 0; offset < data.length; offset += 8192) {
        binary += String.fromCharCode(...data.subarray(offset, offset + 8192));
    }
    return {
        id: crypto.randomUUID(), name, mimeType, size: data.length,
        dataUrl: `data:${mimeType};base64,${btoa(binary)}`,
        category: getAttachmentCategory(mimeType, name),
    };
}

export async function restoreTurnImages(
    client: CocClient, chatId: string, turnIndex: number, imageCount: number,
): Promise<ChatAttachment[]> {
    return Promise.all(Array.from({ length: imageCount }, async (_, index) => {
        const { attachment } = await chatRpc(client).getAttachment({
            chatId, messageId: `t${turnIndex}`, attachmentId: `a${index + 1}`,
        });
        if (!attachment || !attachment.mimeType.startsWith('image/') || attachment.data.length !== Number(attachment.sizeBytes)) {
            throw new Error('Image unavailable');
        }
        return restoredAttachment(attachment.name, attachment.mimeType, attachment.data);
    }));
}

export async function restoreTurnFiles(
    client: CocClient, chatId: string, turnIndex: number, imageCount: number, files: AttachedFileBlock[],
): Promise<ChatAttachment[]> {
    return Promise.all(files.map(async (file, index) => {
        const { attachment } = await chatRpc(client).getAttachment({
            chatId, messageId: `t${turnIndex}`, attachmentId: `a${imageCount + index + 1}`,
        });
        if (!attachment || (file.size >= 0 && attachment.data.length !== file.size)) throw new Error('Attachment unavailable');
        const mimeType = file.type || 'text/plain';
        return restoredAttachment(file.name, mimeType, attachment.data);
    }));
}
