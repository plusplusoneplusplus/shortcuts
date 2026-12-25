/**
 * Verifies:
 *  - initial fetch on mount
 *  - resolve / unresolve / delete / update operations send the right comment updates/deletes
 *  - state updates after each operation
 *  - refresh on the owning server's `comments` change signal for the workspace
 *  - stale reads after a commit switch are dropped
 *  - no-op when wsId or hash is empty
 */

// @vitest-environment jsdom
import { createHash } from 'crypto';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, act, waitFor } from '@testing-library/react';
import { emitServerChange, serverChangesFake } from '../../helpers/server-changes';
import { useAllCommitComments } from '../../../src/react/features/git/hooks/useAllCommitComments';
import type { DiffComment, DiffCommentContext } from '../../../src/comments/diff-comment-types';

/** The CommentsApi calls the hook makes (diff kind). */
const comments = vi.hoisted(() => ({ listAll: vi.fn(), update: vi.fn(), delete: vi.fn(), resolve: vi.fn() }));
vi.mock('../../../src/react/api/comments', () => ({ commentsApi: () => comments }));

// ============================================================================
// Shared test data
// ============================================================================

const mockCtx: DiffCommentContext = {
    repositoryId: 'repo-1',
    oldRef: 'abc123^',
    newRef: 'abc123',
    filePath: 'src/index.ts',
};

/** The storage key of a diff context: SHA-256 of repositoryId + oldRef + newRef + filePath (working tree: repositoryId + filePath + 'working-tree'). */
const keyOf = (c: { repositoryId: string; oldRef: string; newRef: string; filePath: string }) =>
    createHash('sha256').update(c.newRef === 'working-tree' ? c.repositoryId + c.filePath + 'working-tree' : c.repositoryId + c.oldRef + c.newRef + c.filePath, 'utf8').digest('hex');
/** The real storage key of mockCtx, hashed with Node's crypto rather than a stand-in. */
const STORAGE_KEY = keyOf(mockCtx);

function makeComment(overrides: Partial<DiffComment> = {}): DiffComment {
    return {
        id: 'c1',
        context: mockCtx,
        selection: { diffLineStart: 1, diffLineEnd: 1, side: 'added', startColumn: 0, endColumn: 5 },
        selectedText: 'foo',
        comment: 'review this',
        status: 'open',
        createdAt: '2024-01-01T00:00:00Z',
        updatedAt: '2024-01-01T00:00:00Z',
        ...overrides,
    };
}

// ============================================================================
// Setup / Teardown
// ============================================================================

let fetchMock: ReturnType<typeof vi.fn>;

beforeEach(() => {


    fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    for (const fn of Object.values(comments)) {fn.mockReset();}
    comments.listAll.mockResolvedValue([]);
});

afterEach(() => {
    vi.unstubAllGlobals();
    vi.clearAllMocks();
});

// ============================================================================
// Helpers
// ============================================================================

/** A queue task poll answer (the resolve flows wait for the task). */
const completedTask = { ok: true, json: async () => ({ task: { status: 'completed', result: {} } }) };

// ============================================================================
// Tests
// ============================================================================

describe('useAllCommitComments', () => {
    it('returns empty state initially and fetches on mount', async () => {
        const comment = makeComment();
        comments.listAll.mockResolvedValueOnce([comment]);

        const { result } = renderHook(() => useAllCommitComments('ws-1', 'abc123'));

        expect(result.current.loading).toBe(true);
        expect(result.current.comments).toEqual([]);

        await waitFor(() => expect(result.current.loading).toBe(false));

        expect(result.current.comments).toHaveLength(1);
        expect(result.current.comments[0].id).toBe('c1');

        // The commit's range is read
        expect(comments.listAll).toHaveBeenCalledWith('ws-1', 'diff', expect.objectContaining({ newRef: 'abc123' }));
    });

    it('returns empty comments when wsId is empty', async () => {
        const { result } = renderHook(() => useAllCommitComments('', 'abc123'));

        // Should not trigger a read
        await waitFor(() => expect(result.current.loading).toBe(false));
        expect(comments.listAll).not.toHaveBeenCalled();
        expect(result.current.comments).toEqual([]);
    });

    it('returns empty comments when hash is empty', async () => {
        const { result } = renderHook(() => useAllCommitComments('ws-1', ''));

        await waitFor(() => expect(result.current.loading).toBe(false));
        expect(comments.listAll).not.toHaveBeenCalled();
        expect(result.current.comments).toEqual([]);
    });

    it('resolveComment sends PATCH with status resolved and updates state', async () => {
        const comment = makeComment({ status: 'open' });
        const resolved = { ...comment, status: 'resolved' as const };

        comments.listAll.mockResolvedValueOnce([comment]);
        comments.update.mockResolvedValueOnce(resolved);

        const { result } = renderHook(() => useAllCommitComments('ws-1', 'abc123'));
        await waitFor(() => expect(result.current.loading).toBe(false));

        await act(async () => {
            await result.current.resolveComment(comment);
        });

        // Verify the update was sent
        expect(comments.update).toHaveBeenCalledWith('ws-1', 'diff', STORAGE_KEY, 'c1', { status: 'resolved' });

        // Verify state updated
        expect(result.current.comments[0].status).toBe('resolved');
    });

    it('unresolveComment sends PATCH with status open and updates state', async () => {
        const comment = makeComment({ status: 'resolved' });
        const reopened = { ...comment, status: 'open' as const };

        comments.listAll.mockResolvedValueOnce([comment]);
        comments.update.mockResolvedValueOnce(reopened);

        const { result } = renderHook(() => useAllCommitComments('ws-1', 'abc123'));
        await waitFor(() => expect(result.current.loading).toBe(false));

        await act(async () => {
            await result.current.unresolveComment(comment);
        });

        expect(comments.update).toHaveBeenCalledWith('ws-1', 'diff', STORAGE_KEY, 'c1', { status: 'open' });
        expect(result.current.comments[0].status).toBe('open');
    });

    it('deleteComment sends DELETE and removes comment from state', async () => {
        const comment = makeComment();

        comments.listAll.mockResolvedValueOnce([comment]);
        comments.delete.mockResolvedValueOnce(undefined);

        const { result } = renderHook(() => useAllCommitComments('ws-1', 'abc123'));
        await waitFor(() => expect(result.current.loading).toBe(false));
        expect(result.current.comments).toHaveLength(1);

        await act(async () => {
            await result.current.deleteComment(comment);
        });

        expect(comments.delete).toHaveBeenCalledWith('ws-1', 'diff', STORAGE_KEY, 'c1');
        expect(result.current.comments).toHaveLength(0);
    });

    it('updateComment sends PATCH with given updates', async () => {
        const comment = makeComment();
        const updated = { ...comment, comment: 'updated text' };

        comments.listAll.mockResolvedValueOnce([comment]);
        comments.update.mockResolvedValueOnce(updated);

        const { result } = renderHook(() => useAllCommitComments('ws-1', 'abc123'));
        await waitFor(() => expect(result.current.loading).toBe(false));

        await act(async () => {
            await result.current.updateComment(comment, { comment: 'updated text' });
        });

        expect(comments.update).toHaveBeenCalledWith('ws-1', 'diff', STORAGE_KEY, 'c1', { comment: 'updated text' });
        expect(result.current.comments[0].comment).toBe('updated text');
    });

    it('handles a read error gracefully and returns empty comments', async () => {
        comments.listAll.mockRejectedValueOnce(new Error('Network error'));

        const { result } = renderHook(() => useAllCommitComments('ws-1', 'abc123'));
        await waitFor(() => expect(result.current.loading).toBe(false));

        expect(result.current.comments).toEqual([]);
    });

    it('re-fetches on a comment change signal of its workspace', async () => {
        const comment = makeComment();
        const updated = makeComment({ comment: 'after update' });

        comments.listAll
            .mockResolvedValueOnce([comment])    // initial read
            .mockResolvedValueOnce([updated]);   // after the signal

        const { result } = renderHook(() => useAllCommitComments('ws-1', 'abc123'));
        await waitFor(() => expect(result.current.loading).toBe(false));

        await act(async () => { emitServerChange('comments', ['ws-1']); });

        await waitFor(() => expect(result.current.comments[0].comment).toBe('after update'));
    });

    it('ignores comment changes of another workspace', async () => {
        comments.listAll.mockResolvedValue([makeComment()]);
        const { result } = renderHook(() => useAllCommitComments('ws-1', 'abc123'));
        await waitFor(() => expect(result.current.loading).toBe(false));
        const calls = comments.listAll.mock.calls.length;

        await act(async () => { emitServerChange('comments', ['ws-2']); });

        expect(comments.listAll.mock.calls.length).toBe(calls);
    });

    it('drops a late response for the previous commit after a commit switch', async () => {
        let resolveOld: (value: unknown) => void = () => undefined;
        comments.listAll
            .mockImplementationOnce(() => new Promise(r => { resolveOld = r; }))
            .mockResolvedValueOnce([makeComment({ id: 'new', comment: 'new commit' })]);

        const { result, rerender } = renderHook(({ hash }) => useAllCommitComments('ws-1', hash), { initialProps: { hash: 'old111' } });
        rerender({ hash: 'abc123' });
        await waitFor(() => expect(result.current.comments.map(c => c.id)).toEqual(['new']));

        await act(async () => { resolveOld([makeComment({ id: 'old', comment: 'old commit' })]); });

        expect(result.current.comments.map(c => c.id)).toEqual(['new']);
    });

    it('exposes a load error instead of an empty success', async () => {
        comments.listAll.mockRejectedValueOnce(new Error('boom'));
        const { result } = renderHook(() => useAllCommitComments('ws-1', 'abc123'));
        await waitFor(() => expect(result.current.loading).toBe(false));
        expect(result.current.comments).toEqual([]);
        expect(result.current.error).toBeTruthy();
    });

    it('copyAllCommentsAsPrompt groups comments by file and writes prompt to clipboard', async () => {
        const writeText = vi.fn().mockResolvedValue(undefined);
        Object.assign(navigator, { clipboard: { writeText } });

        const c1 = makeComment({ id: 'c1', context: { ...mockCtx, filePath: 'src/a.ts' }, comment: 'fix this' });
        const c2 = makeComment({ id: 'c2', context: { ...mockCtx, filePath: 'src/b.ts' }, comment: 'rename' });
        comments.listAll.mockResolvedValueOnce([c1, c2]);

        const { result } = renderHook(() => useAllCommitComments('ws-1', 'abc123'));
        await waitFor(() => expect(result.current.loading).toBe(false));

        await act(async () => { await result.current.copyAllCommentsAsPrompt(); });

        expect(writeText).toHaveBeenCalledOnce();
        const written: string = writeText.mock.calls[0][0];
        expect(written).toContain('commit abc123');
        expect(written).toContain('src/a.ts');
        expect(written).toContain('src/b.ts');
        expect(written).toContain('fix this');
        expect(written).toContain('rename');
    });

    it('copyAllCommentsAsPrompt does nothing when there are no comments', async () => {
        const writeText = vi.fn();
        Object.assign(navigator, { clipboard: { writeText } });

        comments.listAll.mockResolvedValueOnce([]);

        const { result } = renderHook(() => useAllCommitComments('ws-1', 'abc123'));
        await waitFor(() => expect(result.current.loading).toBe(false));

        await act(async () => { await result.current.copyAllCommentsAsPrompt(); });

        expect(writeText).not.toHaveBeenCalled();
    });

    it('copyAllCommentsAsPrompt prompt header references the commit hash', async () => {
        const writeText = vi.fn().mockResolvedValue(undefined);
        Object.assign(navigator, { clipboard: { writeText } });

        const c1 = makeComment({ id: 'c1', context: { ...mockCtx, oldRef: 'deadbeef^', newRef: 'deadbeef', filePath: 'src/x.ts' } });
        comments.listAll.mockResolvedValueOnce([c1]);

        const { result } = renderHook(() => useAllCommitComments('ws-1', 'deadbeef'));
        await waitFor(() => expect(result.current.loading).toBe(false));

        await act(async () => { await result.current.copyAllCommentsAsPrompt(); });

        const written: string = writeText.mock.calls[0][0];
        expect(written).toContain('deadbeef');
    });

    it('copyAllCommentsAsPrompt rejects when the clipboard write fails', async () => {
        Object.assign(navigator, { clipboard: { writeText: vi.fn().mockRejectedValue(new Error('denied')) } });
        comments.listAll.mockResolvedValueOnce([makeComment()]);

        const { result } = renderHook(() => useAllCommitComments('ws-1', 'abc123'));
        await waitFor(() => expect(result.current.loading).toBe(false));

        await expect(result.current.copyAllCommentsAsPrompt()).rejects.toThrow('Could not copy to clipboard');
    });

    it('stops listening on unmount', async () => {
        comments.listAll.mockResolvedValue([]);

        const { unmount } = renderHook(() => useAllCommitComments('ws-1', 'abc123'));
        await waitFor(() => expect(serverChangesFake.listeners.get('comments')?.size).toBe(1));

        unmount();

        expect(serverChangesFake.listeners.get('comments')?.size ?? 0).toBe(0);
    });

    // ── resolveWithAI — commit-level batch resolve ───────────────────

    it('resolveWithAI calls comments/resolve endpoint with oldRef/newRef and refreshes', async () => {
        const comment = makeComment();
        comments.listAll.mockResolvedValueOnce([comment]).mockResolvedValueOnce([]); // initial read, refresh
        comments.resolve.mockResolvedValueOnce({ taskId: 'task-1' });
        fetchMock.mockResolvedValueOnce(completedTask); // poll

        const { result } = renderHook(() => useAllCommitComments('ws-1', 'abc123'));
        await waitFor(() => expect(result.current.loading).toBe(false));

        await act(async () => {
            await result.current.resolveWithAI();
        });

        // Verify the resolve request
        expect(comments.resolve).toHaveBeenCalledTimes(1);
        const body = comments.resolve.mock.calls[0][3];
        expect(body.oldRef).toBe('abc123^');
        expect(body.newRef).toBe('abc123');
        expect(body.filePath).toBeUndefined();
    });

    it('resolveWithAI sets and clears resolving state', async () => {
        let resolvePost: any;
        comments.listAll.mockResolvedValueOnce([makeComment()]);
        comments.resolve.mockImplementationOnce(() => new Promise(r => { resolvePost = r; }));

        const { result } = renderHook(() => useAllCommitComments('ws-1', 'abc123'));
        await waitFor(() => expect(result.current.loading).toBe(false));

        let resolvePromise: Promise<void>;
        act(() => {
            resolvePromise = result.current.resolveWithAI();
        });

        await waitFor(() => expect(result.current.resolving).toBe(true));

        resolvePost!({});
        await act(async () => { await resolvePromise!; });

        expect(result.current.resolving).toBe(false);
    });

    // ── fixWithAI — single comment resolve ────────────────────────────

    it('fixWithAI calls comments/resolve with commentId and filePath from comment context', async () => {
        const comment = makeComment({ id: 'c1' });
        comments.listAll.mockResolvedValueOnce([comment]).mockResolvedValueOnce([]); // initial read, refresh
        comments.resolve.mockResolvedValueOnce({ taskId: 'task-2' });
        fetchMock.mockResolvedValueOnce(completedTask); // poll

        const { result } = renderHook(() => useAllCommitComments('ws-1', 'abc123'));
        await waitFor(() => expect(result.current.loading).toBe(false));

        await act(async () => {
            await result.current.fixWithAI('c1');
        });

        expect(comments.resolve).toHaveBeenCalledTimes(1);
        const body = comments.resolve.mock.calls[0][3];
        expect(body.commentId).toBe('c1');
        expect(body.oldRef).toBe(comment.context.oldRef);
        expect(body.newRef).toBe(comment.context.newRef);
        expect(body.filePath).toBe(comment.context.filePath);
    });

    it('fixWithAI sets and clears aiLoadingIds', async () => {
        let resolvePost: any;
        comments.listAll.mockResolvedValueOnce([makeComment({ id: 'c1' })]);
        comments.resolve.mockImplementationOnce(() => new Promise(r => { resolvePost = r; }));

        const { result } = renderHook(() => useAllCommitComments('ws-1', 'abc123'));
        await waitFor(() => expect(result.current.loading).toBe(false));

        let fixPromise: Promise<void>;
        act(() => {
            fixPromise = result.current.fixWithAI('c1');
        });

        await waitFor(() => expect(result.current.aiLoadingIds.has('c1')).toBe(true));

        resolvePost!({});
        await act(async () => { await fixPromise!; });

        expect(result.current.aiLoadingIds.has('c1')).toBe(false);
    });

    it('fixWithAI sets aiErrors on failure', async () => {
        comments.listAll.mockResolvedValueOnce([makeComment({ id: 'c1' })]);
        comments.resolve.mockRejectedValueOnce(new Error('Internal Server Error'));

        const { result } = renderHook(() => useAllCommitComments('ws-1', 'abc123'));
        await waitFor(() => expect(result.current.loading).toBe(false));

        await act(async () => {
            await result.current.fixWithAI('c1');
        });

        expect(result.current.aiErrors.has('c1')).toBe(true);
    });

    it('fixWithAI no-ops when comment not found', async () => {
        comments.listAll.mockResolvedValueOnce([]);

        const { result } = renderHook(() => useAllCommitComments('ws-1', 'abc123'));
        await waitFor(() => expect(result.current.loading).toBe(false));

        await act(async () => {
            await result.current.fixWithAI('nonexistent');
        });

        // No resolve request and no extra calls
        expect(comments.resolve).not.toHaveBeenCalled();
        expect(fetchMock).not.toHaveBeenCalled();
    });

    // ── clearAiError ─────────────────────────────────────────────────

    it('clearAiError removes error for a specific comment', async () => {
        comments.listAll.mockResolvedValueOnce([makeComment({ id: 'c1' })]);
        comments.resolve.mockRejectedValueOnce(new Error('Internal Server Error'));

        const { result } = renderHook(() => useAllCommitComments('ws-1', 'abc123'));
        await waitFor(() => expect(result.current.loading).toBe(false));

        await act(async () => {
            await result.current.fixWithAI('c1');
        });

        expect(result.current.aiErrors.has('c1')).toBe(true);

        act(() => {
            result.current.clearAiError('c1');
        });

        expect(result.current.aiErrors.has('c1')).toBe(false);
    });
});
