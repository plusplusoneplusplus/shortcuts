import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { noteCommentsApi, noteCommentToThread } from '../../../src/react/features/notes/noteCommentsApi';
import { resetSpaCocClientForTests } from '../../../src/react/api/cocClient';

vi.mock('../../../src/react/utils/config', () => ({
    isContainerMode: () => false,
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

function json(body: unknown, status = 200): Response {
    return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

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
    const mockFetch = vi.fn();

    beforeEach(() => {
        resetSpaCocClientForTests();
        globalThis.fetch = mockFetch as unknown as typeof fetch;
    });

    afterEach(() => {
        resetSpaCocClientForTests();
        vi.resetAllMocks();
    });

    const call = (i: number) => ({ url: mockFetch.mock.calls[i][0] as string, init: mockFetch.mock.calls[i][1] as RequestInit });

    it('lists and creates note comments on the shared route, scoped by root', async () => {
        mockFetch.mockResolvedValueOnce(json({ comments: [comment] })).mockResolvedValueOnce(json({ comment }, 201));

        await expect(noteCommentsApi.list('ws/1', 'Notebook/Page.md', 'docs/notes')).resolves.toEqual([noteCommentToThread(comment)]);
        await expect(noteCommentsApi.create('ws/1', 'Page.md', anchor, 'Tighten')).resolves.toMatchObject({ id: 'c1' });

        expect(call(0).url).toBe('/api/workspaces/ws%2F1/comments?kind=note&key=Notebook%2FPage.md&root=docs%2Fnotes');
        expect(call(1).url).toBe('/api/workspaces/ws%2F1/comments?kind=note&key=Page.md');
        expect(JSON.parse(call(1).init.body as string)).toEqual({ anchor, comment: 'Tighten' });
    });

    it('edits the comment for the first message and a reply otherwise', async () => {
        mockFetch.mockResolvedValueOnce(json({ comment })).mockResolvedValueOnce(json({ reply: comment.replies[0] }));

        await noteCommentsApi.editMessage('ws', 'Page.md', 'c1', 'c1', 'New text');
        await noteCommentsApi.editMessage('ws', 'Page.md', 'c1', 'r1', 'New reply');

        expect(call(0)).toMatchObject({ url: '/api/workspaces/ws/comments/c1?kind=note&key=Page.md', init: { method: 'PATCH' } });
        expect(JSON.parse(call(0).init.body as string)).toEqual({ comment: 'New text' });
        expect(call(1)).toMatchObject({ url: '/api/workspaces/ws/comments/c1/replies/r1?kind=note&key=Page.md', init: { method: 'PATCH' } });
        expect(JSON.parse(call(1).init.body as string)).toEqual({ text: 'New reply' });
    });

    it('sets status with resolvedAt, saves anchors, and starts Resolve with AI', async () => {
        mockFetch
            .mockResolvedValueOnce(json({ comment }))
            .mockResolvedValueOnce(json({ comment }))
            .mockResolvedValueOnce(json({ comment }))
            .mockResolvedValueOnce(json({ taskId: 't1', totalCount: 1 }, 202));

        await noteCommentsApi.setStatus('ws', 'Page.md', 'c1', 'resolved');
        await noteCommentsApi.setStatus('ws', 'Page.md', 'c1', 'open');
        await noteCommentsApi.updateAnchor('ws', 'Page.md', 'c1', { quotedText: 'moved', prefix: 'a', suffix: 'b' });
        await expect(noteCommentsApi.resolveWithAI('ws', 'Page.md', '# Doc', 'ctx', 'r')).resolves.toMatchObject({ taskId: 't1' });

        expect(JSON.parse(call(0).init.body as string)).toMatchObject({ status: 'resolved', resolvedAt: expect.any(String) });
        expect(JSON.parse(call(1).init.body as string)).toEqual({ status: 'open', resolvedAt: null });
        expect(JSON.parse(call(2).init.body as string)).toEqual({ anchor: { quotedText: 'moved', prefix: 'a', suffix: 'b' }, selectedText: 'moved' });
        expect(call(3).url).toBe('/api/workspaces/ws/comments/resolve?kind=note&key=Page.md&root=r');
        expect(JSON.parse(call(3).init.body as string)).toEqual({ documentContent: '# Doc', userContext: 'ctx' });
    });
});
