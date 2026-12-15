import { describe, it, expect, vi } from 'vitest';
vi.unmock('../../../src/react/api/rpc');
vi.unmock('../../../src/react/api/comments');
import type { CocClient } from '../../../src/react/api/coc-client';
import { decodeCommentId, encodeCommentId } from '@plusplusoneplusplus/coc-api';
import { commentsApi } from '../../../src/react/api/comments';

function connectResponse(body: unknown): Response {
    return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
}

const bodyOf = (fetchMock: ReturnType<typeof vi.fn>, call = 0) => {
    const body = fetchMock.mock.calls[call][1]?.body;
    return JSON.parse(typeof body === 'string' ? body : new TextDecoder().decode(body as Uint8Array));
};

function clientAt(baseUrl: string, fetchMock: ReturnType<typeof vi.fn>): CocClient {
    return { options: { baseUrl, apiBasePath: '/api', fetch: fetchMock } } as unknown as CocClient;
}

const id = (commentId: string, replyId?: string) =>
    encodeCommentId({ workspaceId: 'ws-1', kind: 'diff', key: 'sk1', params: {}, commentId, ...(replyId ? { replyId } : {}) });

const commentJson = {
    id: id('c1'),
    target: { repoId: 'ws-1', kind: 'diff', key: 'sk1' },
    data: { comment: 'Hi', status: 'open', context: { filePath: 'a.ts' } },
    createdAt: '2026-12-01T00:00:00Z',
    replies: [{ id: id('c1', 'r1'), parentId: id('c1'), author: 'AI', text: 'ok', isAi: true, createdAt: '2026-12-01T00:01:00Z' }],
};

describe('commentsApi over CommentService', () => {
    it("lists diff comments in a range in the REST shape on the client's own server", async () => {
        const fetchMock = vi.fn().mockImplementation(async () => connectResponse({ comments: [commentJson] }));
        const list = await commentsApi(clientAt('https://remote.test', fetchMock)).listAll('ws-1', 'diff', { oldRef: 'a', newRef: 'b' });

        expect(String(fetchMock.mock.calls[0][0])).toBe('https://remote.test/rpc/coc.v1.CommentService/ListComments');
        expect(bodyOf(fetchMock)).toEqual({ target: { repoId: 'ws-1', kind: 'diff', params: { oldRef: 'a', newRef: 'b' } } });
        expect(list).toEqual([{
            comment: 'Hi', status: 'open', context: { filePath: 'a.ts' }, id: 'c1', createdAt: '2026-12-01T00:00:00.000Z', updatedAt: undefined,
            replies: [{ id: 'r1', author: 'AI', text: 'ok', createdAt: '2026-12-01T00:01:00.000Z', isAI: true }],
        }]);
    });

    it('updates a comment by its opaque id with a data mask', async () => {
        const fetchMock = vi.fn().mockImplementation(async () => connectResponse({ comment: commentJson }));
        await commentsApi(clientAt('', fetchMock)).update('ws-1', 'diff', 'sk1', 'c1', { status: 'resolved' } as never);
        const body = bodyOf(fetchMock);
        expect(decodeCommentId(body.comment.id)).toMatchObject({ workspaceId: 'ws-1', kind: 'diff', key: 'sk1', commentId: 'c1' });
        expect(body).toMatchObject({ comment: { data: { status: 'resolved' } }, updateMask: 'data' });
    });

    it('scopes a project workspace by project and keeps a note root', async () => {
        const fetchMock = vi.fn().mockImplementation(async () => connectResponse({ comments: [] }));
        await commentsApi(clientAt('', fetchMock)).list('group-app', 'note', { key: 'a.md', root: 'r1' });
        expect(bodyOf(fetchMock)).toEqual({ target: { projectId: 'group-app', kind: 'note', key: 'a.md', params: { root: 'r1' } } });
    });

    it('answers counts as plain numbers', async () => {
        const fetchMock = vi.fn().mockImplementation(async () => connectResponse({ counts: { 'a.ts': '2' } }));
        expect(await commentsApi(clientAt('', fetchMock)).counts('ws-1', 'diff', { oldRef: 'a', newRef: 'b', status: ['open'] })).toEqual({ 'a.ts': 2 });
        expect(bodyOf(fetchMock)).toEqual({ target: { repoId: 'ws-1', kind: 'diff', params: { oldRef: 'a', newRef: 'b', status: 'open' } }, view: 'COMMENT_VIEW_COUNTS' });
        expect(String(fetchMock.mock.calls[0][0])).toMatch(/CommentService\/ListComments$/);
    });
});
