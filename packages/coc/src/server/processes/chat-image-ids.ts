/**
 * Stable ids for the images a user attached to a chat, so the chat's agent can
 * hand them to another thread (`send_message` `attachments`).
 *
 * A user turn stores its images as data URLs, so an image's id is a short hash
 * of its data URL: it needs no extra storage, survives restarts, and resolves
 * against the chat's own history only — an agent can't name a file it was not
 * given.
 */

import { createHash } from 'crypto';
import { isQueueProcessId, toTaskId, type ProcessStore } from '@plusplusoneplusplus/forge';
import { type AttachmentPayload, parseGenericDataUrl } from '@plusplusoneplusplus/coc-native';

/** Same cap as the images one user message keeps. */
export const MAX_FORWARDED_IMAGES = 5;

const ID_PATTERN = /^img_[0-9a-f]{10}$/;

/** The id an image data URL goes by in its chat. */
export function chatImageId(dataUrl: string): string {
    return `img_${createHash('sha256').update(dataUrl).digest('hex').slice(0, 10)}`;
}

/**
 * The line a turn's prompt carries when it has images, naming their ids.
 * Empty when there are none.
 */
export function chatImageIdsBlock(images: readonly unknown[] | undefined): string {
    const ids = [...new Set((images ?? []).filter((image): image is string => typeof image === 'string'
        && image.startsWith('data:image/')).map(chatImageId))];
    if (ids.length === 0) return '';
    return `\n\n<attached_images ids="${ids.join(', ')}">To give another thread these images, pass their ids in send_message \`attachments\`.</attached_images>`;
}

function extensionFor(mimeType: string): string {
    const subtype = mimeType.split('/')[1]?.toLowerCase() ?? 'png';
    if (subtype === 'jpeg') return 'jpg';
    if (subtype === 'svg+xml') return 'svg';
    return subtype.replace(/[^a-z0-9]/g, '') || 'png';
}

/**
 * Wire attachments (`dataUrl` form, as the composer sends them) for the given
 * image ids of a chat. Fails as a whole when an id is unknown, so a thread is
 * never started with some of the images silently missing.
 */
export async function resolveChatImages(
    store: ProcessStore,
    processId: string | undefined,
    ids: readonly unknown[],
): Promise<{ attachments: AttachmentPayload[] } | { error: string }> {
    if (ids.length === 0) return { attachments: [] };
    if (!processId) return { error: 'attachments need a chat to take the images from; none is known here.' };
    const unique = [...new Set(ids)];
    if (unique.length > MAX_FORWARDED_IMAGES) {
        return { error: `attachments takes at most ${MAX_FORWARDED_IMAGES} image ids.` };
    }
    const bad = unique.filter(id => typeof id !== 'string' || !ID_PATTERN.test(id));
    if (bad.length > 0) {
        return { error: `Invalid attachment id: ${bad.map(String).join(', ')}. Use the img_… ids listed with the user's message.` };
    }
    let proc = await store.getProcess(processId);
    if (!proc && isQueueProcessId(processId)) proc = await store.getProcess(toTaskId(processId));
    const byId = new Map<string, string>();
    for (const turn of proc?.conversationTurns ?? []) {
        if (turn.role !== 'user') continue;
        for (const image of turn.images ?? []) {
            if (typeof image === 'string') byId.set(chatImageId(image), image);
        }
    }
    const missing = (unique as string[]).filter(id => !byId.has(id));
    if (missing.length > 0) {
        return { error: `Unknown attachment id: ${missing.join(', ')}. Only images attached to this chat can be sent. No message was sent.` };
    }
    const attachments: AttachmentPayload[] = [];
    for (const id of unique as string[]) {
        const dataUrl = byId.get(id)!;
        const parsed = parseGenericDataUrl(dataUrl);
        if (!parsed) return { error: `Image ${id} could not be read. No message was sent.` };
        attachments.push({ name: `${id}.${extensionFor(parsed.mimeType)}`, mimeType: parsed.mimeType, size: parsed.buffer.length, dataUrl });
    }
    return { attachments };
}
