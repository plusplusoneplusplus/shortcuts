import * as http from 'http';
import type { AddressInfo } from 'net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Code } from '@connectrpc/connect';
import { CommentService, CommentView, createCocClient, createCocTransport, decodeCommentId } from '@plusplusoneplusplus/coc-api';

vi.mock('../../src/server/core/one-shot-ai', () => ({
    invokeOneShotAI: vi.fn(async (prompt: string) => ({ success: true, response: `answer to: ${prompt}` })),
}));

import { createCommentOps, type CommentKindHandler } from '../../src/server/comments/comment-ops';
import { createRpcHandler } from '../../src/server/rpc/rpc-handler';
import { registerCommentService } from '../../src/server/rpc/comment-service';
import type { BaseComment } from '../../src/server/tasks/comments/base-comments-manager';

type C = BaseComment & Record<string, unknown>;

/** An in-memory comment kind; `byData` kinds take the target key from the body (like diff). */
function memoryKind(kind: string, byData = false) {
    const store = new Map<string, C[]>();
    const slot = (ws: string, key: string) => `${ws}\u0000${key}`;
    const onChange = vi.fn();
    const handler: CommentKindHandler<C> = {
        kind,
        isValidKey: key => key.length > 0 && !key.includes('..'),
        read: async t => [...(store.get(slot(t.wsId, t.key)) ?? [])],
        write: async (t, comments) => { store.set(slot(t.wsId, t.key), comments); },
        ...(byData ? {
            listAll: async (ws: string, query: URLSearchParams) => [...store.entries()]
                .filter(([k]) => k.startsWith(`${ws}\u0000`)).flatMap(([, v]) => v)
                .filter(c => !query.get('file') || c.file === query.get('file')),
            keyOf: (c: C) => `k-${String(c.file)}`,
        } : {}),
        async create(ws, key, query, body) {
            if (!body.comment) {return { error: 'Missing required field: comment' };}
            const k = byData ? `k-${String(body.file)}` : key;
            if (!k) {return { error: 'Missing required query parameter: key' };}
            const now = new Date().toISOString();
            const comment = { id: crypto.randomUUID(), status: 'open', ...body, root: query.get('root') ?? undefined, createdAt: now, updatedAt: now, replies: [] } as C;
            store.set(slot(ws, k), [...(store.get(slot(ws, k)) ?? []), comment]);
            return { comment, key: k };
        },
        askAIPrompt: (c, body) => `${String(c.comment)} / ${String(body.question)}`,
        resolve: async (_ws, key, _query, body) => (body.fail ? { error: 'No open comments found' } : { started: true, key: key ?? null }),
        counts: async ws => Object.fromEntries([...store.entries()].filter(([k]) => k.startsWith(`${ws}\u0000`)).map(([k, v]) => [k.split('\u0000')[1], v.length])),
        onChange,
    };
    return { handler, onChange };
}

describe('Connect RPC: CommentService', () => {
    let server: http.Server;
    let baseUrl: string;
    let file: ReturnType<typeof memoryKind>;

    beforeEach(async () => {
        file = memoryKind('file');
        const ops = createCommentOps([file.handler, memoryKind('diff', true).handler]);
        const handleRpc = createRpcHandler(router => registerCommentService(router, ops));
        server = http.createServer((req, res) => { if (!handleRpc(req, res)) { res.writeHead(404); res.end(); } });
        await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
        baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    });

    afterEach(async () => {
        server.closeAllConnections();
        await new Promise<void>(resolve => server.close(() => resolve()));
    });

    const client = () => createCocClient(CommentService, createCocTransport({ baseUrl }));
    const target = { repoId: 'ws-1', kind: 'file', key: 'tasks/plan.md' };

    it('creates a comment, replies, edits both, and deletes them', async () => {
        const c = client();
        const made = (await c.createComment({ target, data: { comment: 'Tighten', author: 'Me' } })).comment!;
        expect(made.target).toMatchObject(target);
        expect(made.data).toMatchObject({ comment: 'Tighten', status: 'open' });
        expect(made.data).not.toHaveProperty('id');
        expect(decodeCommentId(made.id)).toMatchObject({ workspaceId: 'ws-1', kind: 'file', key: 'tasks/plan.md' });
        expect(file.onChange).toHaveBeenCalledWith(expect.objectContaining({ key: 'tasks/plan.md' }), expect.objectContaining({ action: 'added' }));

        const reply = (await c.createComment({ parentId: made.id, data: { author: 'You', text: 'Done' } })).comment!;
        expect(reply).toMatchObject({ parentId: made.id, author: 'You', text: 'Done' });
        expect((await c.updateComment({ comment: { id: reply.id, text: 'Done now' }, updateMask: { paths: ['text'] } })).comment?.text).toBe('Done now');
        const resolved = (await c.updateComment({ comment: { id: made.id, data: { status: 'resolved' } }, updateMask: { paths: ['data.status'] } })).comment!;
        expect(resolved.data).toMatchObject({ status: 'resolved', comment: 'Tighten' });
        expect(resolved.replies.map(r => r.text)).toEqual(['Done now']);
        // "data" merges camelCase fields (a mask path can't name them over JSON); null clears.
        const merged = (await c.updateComment({ comment: { id: made.id, data: { resolvedAt: '2026-01-01T00:00:00.000Z', selectedText: 'x', id: 'ignored' } }, updateMask: { paths: ['data'] } })).comment!;
        expect(merged.data).toMatchObject({ resolvedAt: '2026-01-01T00:00:00.000Z', selectedText: 'x', status: 'resolved' });
        expect(decodeCommentId(merged.id)?.commentId).toBe(decodeCommentId(made.id)?.commentId);
        const cleared = (await c.updateComment({ comment: { id: made.id, data: { resolvedAt: null } }, updateMask: { paths: ['data'] } })).comment!;
        expect(cleared.data?.resolvedAt ?? null).toBeNull();

        expect((await c.getComment({ id: reply.id })).comment?.text).toBe('Done now');
        expect((await c.listComments({ target })).comments.map(x => x.id)).toEqual([made.id]);

        await c.deleteComment({ id: reply.id });
        expect((await c.getComment({ id: made.id })).comment?.replies).toEqual([]);
        await c.deleteComment({ id: made.id });
        await expect(c.getComment({ id: made.id })).rejects.toMatchObject({ code: Code.NotFound });
    });

    it('maps client errors to Connect codes', async () => {
        const c = client();
        await expect(c.listComments({ target: { ...target, kind: 'nope' } })).rejects.toMatchObject({ code: Code.InvalidArgument });
        await expect(c.listComments({ target: { kind: 'file', key: 'a' } })).rejects.toMatchObject({ code: Code.InvalidArgument });
        await expect(c.createComment({ target, data: {} })).rejects.toMatchObject({ code: Code.InvalidArgument });
        await expect(c.getComment({ id: 'not-an-id' })).rejects.toMatchObject({ code: Code.InvalidArgument });
        const made = (await c.createComment({ target, data: { comment: 'x' } })).comment!;
        await expect(c.updateComment({ comment: { id: made.id }, updateMask: { paths: ['data.id'] } })).rejects.toMatchObject({ code: Code.InvalidArgument });
        await expect(c.updateComment({ comment: { id: made.id }, updateMask: { paths: [] } })).rejects.toMatchObject({ code: Code.InvalidArgument });
        await expect(c.createComment({ parentId: made.id, data: { text: '' } })).rejects.toMatchObject({ code: Code.InvalidArgument });
        await expect(c.resolveComments({ target, data: { fail: true } })).rejects.toMatchObject({ code: Code.InvalidArgument });
        await expect(c.listComments({ target, view: CommentView.TOTALS })).rejects.toMatchObject({ code: Code.InvalidArgument });
        await expect(c.createComment({ target, askAi: true, data: {} })).rejects.toMatchObject({ code: Code.InvalidArgument });
    });

    it('keeps target params (a note root) in the comment id', async () => {
        const c = client();
        const made = (await c.createComment({ target: { ...target, params: { root: 'r1' } }, data: { comment: 'x' } })).comment!;
        expect(decodeCommentId(made.id)?.params).toEqual({ root: 'r1' });
        expect(made.target?.params).toEqual({ root: 'r1' });
        expect((await c.getComment({ id: made.id })).comment?.data).toMatchObject({ root: 'r1' });
    });

    it('lists a kind across targets with each comment under its own key, and counts', async () => {
        const c = client();
        const diff = { repoId: 'ws-1', kind: 'diff' };
        const a = (await c.createComment({ target: diff, data: { comment: 'a', file: 'a.ts' } })).comment!;
        await c.createComment({ target: diff, data: { comment: 'b', file: 'b.ts' } });
        expect(a.target?.key).toBe('k-a.ts');
        const all = (await c.listComments({ target: diff })).comments;
        expect(all.map(x => x.target?.key).sort()).toEqual(['k-a.ts', 'k-b.ts']);
        const filtered = (await c.listComments({ target: { ...diff, params: { file: 'b.ts' } } })).comments;
        expect(filtered.map(x => x.target?.key)).toEqual(['k-b.ts']);
        expect(filtered[0].target?.params).toEqual({});
        const counted = await c.listComments({ target: diff, view: CommentView.COUNTS });
        expect(counted.counts).toEqual({ 'k-a.ts': 1n, 'k-b.ts': 1n });
        expect(counted.comments).toEqual([]);
        // A file list without key needs listAll, which file comments lack.
        await expect(c.listComments({ target: { repoId: 'ws-1', kind: 'file' } })).rejects.toMatchObject({ code: Code.InvalidArgument });
    });

    it('asks AI (an AI reply) and starts a resolve', async () => {
        const c = client();
        const made = (await c.createComment({ target, data: { comment: 'Why?' } })).comment!;
        const asked = await c.createComment({ parentId: made.id, askAi: true, data: { question: 'explain' } });
        expect(asked.answer).toBe('answer to: Why? / explain');
        expect(asked.comment).toMatchObject({ isAi: true, author: 'AI', parentId: made.id });
        expect(asked.parent?.data).toMatchObject({ aiResponse: asked.answer });
        expect((await c.resolveComments({ target, data: {} })).result).toEqual({ started: true, key: 'tasks/plan.md' });
    });
});
