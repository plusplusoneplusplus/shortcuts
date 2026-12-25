/** Web page comments on their way to their chat, and the agent's `reply_page_comment`. */

import { describe, expect, it, vi } from 'vitest';
import { servedToolOf } from '../../../src/agents/types';
import { notifyPageCommentsChanged, sendPageComments, setPageCommentListener } from '../../../src/server/comments/page-comments';
import { APIError } from '../../../src/server/errors';
import { createReplyPageCommentTool } from '../../../src/server/llm-tools/page-comment-tools';

const image = { name: 'page-comment-1.png', mimeType: 'image/png', size: 10, dataUrl: 'data:image/png;base64,aGk=' };

describe('page comments', () => {
    it('go to their chat as one message with their screenshots', async () => {
        const send = vi.fn(async () => ({ delivery: 'queued' }));
        expect(await sendPageComments(send, 'ws', 'chat', { content: 'Look', attachments: [image] })).toBeUndefined();
        expect(send).toHaveBeenLastCalledWith('chat', { content: 'Look', deliveryMode: 'enqueue', attachments: [image], images: [image.dataUrl] }, 'ws');
        await sendPageComments(send, 'ws', 'chat', { content: 'Look', attachments: [] });
        expect(send).toHaveBeenLastCalledWith('chat', { content: 'Look', deliveryMode: 'enqueue' }, 'ws');
    });

    it('say why the chat refused them', async () => {
        const refuse = (error: Error) => sendPageComments(async () => { throw error; }, 'ws', 'chat', { content: 'x', attachments: [] });
        expect(await refuse(new APIError(410, 'The AI session has ended.'))).toEqual({ error: 'The AI session has ended.', status: 410 });
        await expect(refuse(new Error('broken'))).rejects.toThrow('broken');
    });

    it('tell the listener of their data directory about a change', () => {
        const changed = vi.fn();
        setPageCommentListener('/data/a', changed);
        notifyPageCommentsChanged('/data/b', 'ws', 'chat');
        expect(changed).not.toHaveBeenCalled();
        notifyPageCommentsChanged('/data/a', 'ws', 'chat');
        expect(changed).toHaveBeenCalledWith('ws', 'chat');
    });

    it('are answered by coc-server, for this chat only', () => {
        const tool = createReplyPageCommentTool({ dataDir: '/data', workspaceId: 'ws', processId: 'chat' });
        expect(servedToolOf(tool)!.context()).toEqual({ workspaceId: 'ws', processId: 'chat' });
    });
});
