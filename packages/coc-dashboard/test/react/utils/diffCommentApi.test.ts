/**
 * Verifies computeStorageKey, and that listDiffCommentsForRange,
 * patchDiffComment and deleteDiffCommentById send the expected CommentService
 * requests.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
    computeStorageKey,
    listDiffCommentsForRange,
    patchDiffComment,
    deleteDiffCommentById,
} from '../../../src/react/utils/diffCommentApi';
import {
    registerCloneBaseUrls,
    resetCloneRegistryForTests,
} from '../../../src/react/repos/cloneRegistry';
import type { DiffCommentContext } from '../../../src/comments/diff-comment-types';
import { decodeCommentId, encodeCommentId } from '@plusplusoneplusplus/coc-api';
import { rpcError, rpcFetch, type RpcHandler } from '../../helpers/rpc-fetch';

// ============================================================================
// Shared test data
// ============================================================================

const ctx: DiffCommentContext = {
    repositoryId: 'repo-1',
    oldRef: 'abc123',
    newRef: 'def456',
    filePath: 'src/index.ts',
};

const workingTreeCtx: DiffCommentContext = {
    repositoryId: 'repo-1',
    oldRef: 'abc123',
    newRef: 'working-tree',
    filePath: 'src/index.ts',
};

function deterministicKey(): string {
    return new Uint8Array(32).fill(0xab).reduce((s, b) => s + b.toString(16).padStart(2, '0'), '');
}

// ============================================================================
// Setup / Teardown
// ============================================================================

let fetchMock: ReturnType<typeof rpcFetch>;

/** Answer CommentService calls from `handlers` (keyed `CommentService/<Method>`). */
function serve(handlers: Record<string, RpcHandler>) {
    fetchMock = rpcFetch(handlers);
    vi.stubGlobal('fetch', fetchMock);
}

beforeEach(() => {
    vi.stubGlobal('crypto', {
        subtle: {
            digest: vi.fn().mockImplementation(async () =>
                new Uint8Array(32).fill(0xab).buffer
            ),
        },
    });

    serve({});
    resetCloneRegistryForTests();
});

afterEach(() => {
    resetCloneRegistryForTests();
    vi.unstubAllGlobals();
    vi.clearAllMocks();
});

// ============================================================================
// computeStorageKey
// ============================================================================

describe('computeStorageKey', () => {
    it('returns a 64-char hex string for a normal diff context', async () => {
        const key = await computeStorageKey(ctx);
        expect(key).toHaveLength(64);
        expect(key).toMatch(/^[0-9a-f]+$/);
    });

    it('returns a 64-char hex string for a working-tree context', async () => {
        const key = await computeStorageKey(workingTreeCtx);
        expect(key).toHaveLength(64);
    });

    it('encodes normal diff as repositoryId+oldRef+newRef+filePath', async () => {
        const encoder = new TextEncoder();
        const digestSpy = vi.mocked(crypto.subtle.digest);

        await computeStorageKey(ctx);

        expect(digestSpy).toHaveBeenCalledWith(
            'SHA-256',
            encoder.encode(ctx.repositoryId + ctx.oldRef + ctx.newRef + ctx.filePath),
        );
    });

    it('encodes working-tree diff as repositoryId+filePath+"working-tree"', async () => {
        const encoder = new TextEncoder();
        const digestSpy = vi.mocked(crypto.subtle.digest);

        await computeStorageKey(workingTreeCtx);

        expect(digestSpy).toHaveBeenCalledWith(
            'SHA-256',
            encoder.encode(workingTreeCtx.repositoryId + workingTreeCtx.filePath + 'working-tree'),
        );
    });
});

// ============================================================================
// listDiffCommentsForRange
// ============================================================================

const LIST = 'CommentService/ListComments';
/** The opaque id of diff comment `commentId` stored under `key` in ws-1. */
const diffId = (commentId: string, key = '', params: Record<string, string> = {}, workspaceId = 'ws-1') =>
    encodeCommentId({ workspaceId, kind: 'diff', key, params, commentId });

describe('listDiffCommentsForRange', () => {
    it('lists the range on CommentService and answers the comment records', async () => {
        serve({ [LIST]: () => ({ comments: [{ id: diffId('c1', '', { oldRef: 'abc^', newRef: 'abc' }), data: { status: 'open' } }] }) });

        const result = await listDiffCommentsForRange('ws-1', 'abc^', 'abc');

        expect(fetchMock.calls).toEqual([{
            method: LIST, url: '/rpc/coc.v1.CommentService/ListComments',
            body: { target: { repoId: 'ws-1', kind: 'diff', params: { oldRef: 'abc^', newRef: 'abc' } } },
        }]);
        expect(result).toEqual([{ status: 'open', id: 'c1', createdAt: undefined, updatedAt: undefined, replies: [] }]);
    });

    it('returns an empty array when the answer has no comments', async () => {
        serve({ [LIST]: () => ({}) });

        await expect(listDiffCommentsForRange('ws-1', 'a', 'b')).resolves.toEqual([]);
    });

    it('routes a REMOTE clone to its owning server', async () => {
        registerCloneBaseUrls([{ workspaceId: 'ws-remote', baseUrl: 'http://127.0.0.1:4321' }]);
        serve({ [LIST]: () => ({}) });

        await listDiffCommentsForRange('ws-remote', 'a', 'b');

        expect(fetchMock.calls[0].url).toBe('http://127.0.0.1:4321/rpc/coc.v1.CommentService/ListComments');
        expect(fetchMock.calls[0].body.target.repoId).toBe('ws-remote');
    });

    it('a LOCAL workspace still uses a relative, same-origin URL', async () => {
        registerCloneBaseUrls([{ workspaceId: 'ws-remote', baseUrl: 'http://127.0.0.1:4321' }]);
        serve({ [LIST]: () => ({}) });

        await listDiffCommentsForRange('ws-local', 'a', 'b');

        expect(fetchMock.calls[0].url).toBe('/rpc/coc.v1.CommentService/ListComments');
    });

    it('throws when the read fails', async () => {
        serve({ [LIST]: () => { throw rpcError('internal', 'store unavailable'); } });

        await expect(listDiffCommentsForRange('ws-1', 'a', 'b')).rejects.toThrow('store unavailable');
    });
});

// ============================================================================
// patchDiffComment
// ============================================================================

describe('patchDiffComment', () => {
    it('merges the fields into the comment data and returns the updated record', async () => {
        const key = deterministicKey();
        serve({ 'CommentService/UpdateComment': () => ({ comment: { id: diffId('c1', key), data: { status: 'resolved', comment: 'text' } } }) });

        const result = await patchDiffComment('ws-1', key, 'c1', { status: 'resolved' });

        expect(fetchMock.calls.map(c => c.body)).toEqual([{ comment: { id: diffId('c1', key), data: { status: 'resolved' } }, updateMask: 'data' }]);
        expect(decodeCommentId(fetchMock.calls[0].body.comment.id)).toMatchObject({ workspaceId: 'ws-1', kind: 'diff', key, commentId: 'c1' });
        expect(result).toMatchObject({ id: 'c1', status: 'resolved', comment: 'text' });
    });

    it('throws when the update fails', async () => {
        serve({ 'CommentService/UpdateComment': () => { throw rpcError('internal', 'write failed'); } });

        await expect(
            patchDiffComment('ws-1', deterministicKey(), 'c1', { status: 'resolved' })
        ).rejects.toThrow('write failed');
    });
});

// ============================================================================
// deleteDiffCommentById
// ============================================================================

describe('deleteDiffCommentById', () => {
    it('deletes the comment by its opaque id', async () => {
        const key = deterministicKey();
        serve({ 'CommentService/DeleteComment': () => ({}) });

        await deleteDiffCommentById('ws-1', key, 'c1');

        expect(fetchMock.calls.map(c => [c.method, c.body])).toEqual([['CommentService/DeleteComment', { id: diffId('c1', key) }]]);
    });

    it('throws when the comment is gone', async () => {
        serve({ 'CommentService/DeleteComment': () => { throw rpcError('not_found', 'comment not found'); } });

        await expect(
            deleteDiffCommentById('ws-1', deterministicKey(), 'c1')
        ).rejects.toThrow('comment not found');
    });
});
