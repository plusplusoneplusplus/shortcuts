import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { noteCommentsApi, noteCommentToThread } from '../../../src/react/features/notes/noteCommentsApi';
import { resetSpaCocClientForTests } from '../../../src/react/api/cocClient';
import { encodeCommentId } from '@plusplusoneplusplus/coc-api';
import { rpcFetch, type RpcHandler } from '../../helpers/rpc-fetch';

vi.mock('../../../src/react/utils/config', () => ({
    getApiBase: () => '/api',
    isRalphEnabled: () => false,
    isCommitChatLensEnabled: () => false,
}));

const anchor = { quotedText: 'hello', prefix: '', suffix: '' };
const comment = {
    id: 'c1', selectedText: 'hello', comment: 'Tighten', status: 'open' as const, anchor,
    createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-02T00:00:00.000Z',
    replies: [{ id: 'r1', author: 'You', text: 'Agreed', createdAt: '2026-01-02T00:00:00.000Z' }],
};

describe('noteCommentToThread', () => {
    it('makes the comment the first message and replies the rest', () => {
        expect(noteCommentToThread(comment)).toEqual({
            id: 'c1', anchor, status: 'open', createdAt: comment.createdAt,
            comments: [
                { id: 'c1', content: 'Tighten', createdAt: comment.createdAt, updatedAt: comment.updatedAt },
                { id: 'r1', content: 'Agreed', createdAt: '2026-01-02T00:00:00.000Z' },
            ],
        });
    });
});

describe('noteCommentsApi', () => {
    let fetchMock: ReturnType<typeof rpcFetch>;
    /** Note comment ids: the comment (or reply) under `key` in `ws`, with its notes root. */
    const noteId = (commentId: string, key: string, ws = 'ws', params: Record<string, string> = {}, replyId?: string) =>
        encodeCommentId({ workspaceId: ws, kind: 'note', key, params, commentId, ...(replyId ? { replyId } : {}) });
    /** The stored comment as CommentService answers it. */
    const commentJson = (key: string, ws = 'ws', params: Record<string, string> = {}) => ({
        id: noteId('c1', key, ws, params),
        data: { selectedText: comment.selectedText, comment: comment.comment, status: comment.status, anchor },
        createdAt: comment.createdAt, updatedAt: comment.updatedAt,
        replies: [{ id: noteId('c1', key, ws, params, 'r1'), author: 'You', text: 'Agreed', createdAt: '2026-01-02T00:00:00.000Z' }],
    });
    const serve = (handlers: Record<string, RpcHandler>) => {
        fetchMock = rpcFetch(Object.fromEntries(Object.entries(handlers).map(([m, h]) => [`CommentService/${m}`, h])));
        globalThis.fetch = fetchMock as unknown as typeof fetch;
    };
    const bodies = () => fetchMock.calls.map(c => [c.method.replace('CommentService/', ''), c.body]);

    beforeEach(() => {
        resetSpaCocClientForTests();
    });

    afterEach(() => {
        resetSpaCocClientForTests();
        vi.resetAllMocks();
    });

    it('lists and creates note comments, scoped by notes root', async () => {
        serve({
            ListComments: () => ({ comments: [commentJson('Notebook/Page.md', 'ws/1', { root: 'docs/notes' })] }),
            CreateComment: () => ({ comment: commentJson('Page.md', 'ws/1') }),
        });

        await expect(noteCommentsApi.list('ws/1', 'Notebook/Page.md', 'docs/notes')).resolves.toEqual([noteCommentToThread(comment)]);
        await expect(noteCommentsApi.create('ws/1', 'Page.md', anchor, 'Tighten')).resolves.toMatchObject({ id: 'c1' });

        expect(bodies()).toEqual([
            ['ListComments', { target: { repoId: 'ws/1', kind: 'note', key: 'Notebook/Page.md', params: { root: 'docs/notes' } } }],
            ['CreateComment', { target: { repoId: 'ws/1', kind: 'note', key: 'Page.md' }, data: { anchor, comment: 'Tighten' } }],
        ]);
    });

    it('edits the comment for the first message and a reply otherwise', async () => {
        serve({ UpdateComment: req => ({ comment: req.comment.text ? { id: req.comment.id, author: 'You', text: req.comment.text } : commentJson('Page.md') }) });

        await noteCommentsApi.editMessage('ws', 'Page.md', 'c1', 'c1', 'New text');
        await noteCommentsApi.editMessage('ws', 'Page.md', 'c1', 'r1', 'New reply');

        expect(bodies()).toEqual([
            ['UpdateComment', { comment: { id: noteId('c1', 'Page.md'), data: { comment: 'New text' } }, updateMask: 'data' }],
            ['UpdateComment', { comment: { id: noteId('c1', 'Page.md', 'ws', {}, 'r1'), text: 'New reply' }, updateMask: 'text' }],
        ]);
    });

    it('sets status with resolvedAt, saves anchors, and starts Resolve with AI', async () => {
        serve({
            UpdateComment: () => ({ comment: commentJson('Page.md') }),
            ResolveComments: () => ({ result: { taskId: 't1', totalCount: 1 } }),
        });

        await noteCommentsApi.setStatus('ws', 'Page.md', 'c1', 'resolved');
        await noteCommentsApi.setStatus('ws', 'Page.md', 'c1', 'open');
        await noteCommentsApi.updateAnchor('ws', 'Page.md', 'c1', { quotedText: 'moved', prefix: 'a', suffix: 'b' });
        await expect(noteCommentsApi.resolveWithAI('ws', 'Page.md', '# Doc', 'ctx', 'r')).resolves.toMatchObject({ taskId: 't1' });

        const data = fetchMock.calls.map(c => c.body.comment?.data ?? c.body);
        expect(data[0]).toMatchObject({ status: 'resolved', resolvedAt: expect.any(String) });
        expect(data[1]).toEqual({ status: 'open', resolvedAt: null });
        expect(data[2]).toEqual({ anchor: { quotedText: 'moved', prefix: 'a', suffix: 'b' }, selectedText: 'moved' });
        expect(bodies()[3]).toEqual(['ResolveComments', {
            target: { repoId: 'ws', kind: 'note', key: 'Page.md', params: { root: 'r' } },
            data: { documentContent: '# Doc', userContext: 'ctx' },
        }]);
    });
});
