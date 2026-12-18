import { clone } from '@bufbuild/protobuf';
import { MessageSchema, type Message } from './gen/coc/v1/chat_pb';
import type { Attachment } from './gen/coc/v1/common_pb';

/** The id a read gives a message's `index`-th attachment. */
export const attachmentIdOf = (index: number) => `a${index + 1}`;

/**
 * A message as a read sends it: every attachment has its id, and with
 * `omitData` no attachment carries its bytes. Never mutates the input.
 */
export function withAttachmentRefs(message: Message, omitData: boolean): Message {
    if (message.attachments.length === 0) {return message;}
    if (!omitData && message.attachments.every((a, i) => a.id === attachmentIdOf(i))) {return message;}
    const next = clone(MessageSchema, message);
    next.attachments = next.attachments.map((a, i) => {
        a.id = attachmentIdOf(i);
        if (omitData) {a.data = new Uint8Array();}
        return a;
    });
    return next;
}

/** The attachment a GetAttachment id names, with its bytes, or undefined. */
export function findAttachment(message: Message, attachmentId: string): Attachment | undefined {
    const index = message.attachments.findIndex((a, i) => (a.id || attachmentIdOf(i)) === attachmentId);
    if (index < 0) {return undefined;}
    const found = clone(MessageSchema, message).attachments[index];
    found.id = attachmentIdOf(index);
    return found;
}
