/**
 * Image ids a chat's agent uses to hand the user's images to another thread.
 */

import { describe, it, expect, vi } from 'vitest';
import type { ProcessStore } from '@plusplusoneplusplus/forge';
import { resolveChatImages } from '../../../src/server/processes/chat-image-ids';
import { chatImageId } from '../../helpers/chat-image-id';

const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUg==';
const JPG = 'data:image/jpeg;base64,/9j/4AAQSkZJRg==';

function storeWith(turns: Array<{ role: 'user' | 'assistant'; images?: string[] }>, id = 'proc-1'): ProcessStore {
    return {
        getProcess: vi.fn(async (pid: string) => pid === id ? { id, conversationTurns: turns } as never : undefined),
    } as Partial<ProcessStore> as ProcessStore;
}

describe('resolveChatImages', () => {
    const store = storeWith([
        { role: 'user', images: [PNG] },
        { role: 'assistant' },
        { role: 'user', images: [JPG] },
    ]);

    it('returns wire attachments for images from any user turn, deduplicated', async () => {
        const result = await resolveChatImages(store, 'proc-1', [chatImageId(JPG), chatImageId(PNG), chatImageId(JPG)]);
        expect(result).toEqual({ attachments: [
            { name: `${chatImageId(JPG)}.jpg`, mimeType: 'image/jpeg', size: expect.any(Number), dataUrl: JPG },
            { name: `${chatImageId(PNG)}.png`, mimeType: 'image/png', size: expect.any(Number), dataUrl: PNG },
        ] });
    });

    it('resolves through the queue_ alias of the chat', async () => {
        const queued = storeWith([{ role: 'user', images: [PNG] }], 'task-9');
        expect(await resolveChatImages(queued, 'queue_task-9', [chatImageId(PNG)])).toMatchObject({ attachments: [{ dataUrl: PNG }] });
    });

    it('needs nothing when no ids are given', async () => {
        expect(await resolveChatImages(store, undefined, [])).toEqual({ attachments: [] });
    });

    it('fails as a whole on an unknown, malformed or excess id, or without a chat', async () => {
        expect(await resolveChatImages(store, 'proc-1', [chatImageId(PNG), 'img_0000000000'])).toMatchObject({ error: expect.stringContaining('Unknown attachment id: img_0000000000') });
        expect(await resolveChatImages(store, 'proc-1', ['/tmp/coc-attach-x/image.png'])).toMatchObject({ error: expect.stringContaining('Invalid attachment id') });
        expect(await resolveChatImages(store, 'proc-1', [1, 2, 3, 4, 5, 6].map(n => `img_000000000${n}`))).toMatchObject({ error: expect.stringContaining('at most 5') });
        expect(await resolveChatImages(store, undefined, [chatImageId(PNG)])).toMatchObject({ error: expect.stringContaining('no') });
        // An image the assistant produced is not the user's upload.
        const assistantOnly = storeWith([{ role: 'assistant', images: [PNG] }]);
        expect(await resolveChatImages(assistantOnly, 'proc-1', [chatImageId(PNG)])).toMatchObject({ error: expect.stringContaining('Unknown') });
    });
});
