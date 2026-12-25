/**
 * Verifies CRUD operations, AI flows, WebSocket subscription, and
 * isEphemeral flag. Fakes the comment calls (commentsApi), and mocks fetch
 * (queue task polls) and WebSocket to avoid real network calls.
 */

import { createHash } from 'crypto';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, act, waitFor } from '@testing-library/react';
import { useDiffComments } from '../../../src/react/features/git/hooks/useDiffComments';
import { formatDiffCommentPrompt } from '../../../src/react/utils/diffCommentPrompt';
import type { DiffCommentContext, DiffCommentSelection, DiffComment } from '../../../src/comments/diff-comment-types';

/** The CommentsApi calls the hook makes (diff kind). */
const comments = vi.hoisted(() => ({
    listAll: vi.fn(), create: vi.fn(), update: vi.fn(), delete: vi.fn(), askAI: vi.fn(), resolve: vi.fn(),
}));
vi.mock('../../../src/react/api/comments', () => ({ commentsApi: () => comments }));

// ============================================================================
// Test Data
// ============================================================================

/** The storage key of a diff context: SHA-256 of repositoryId + oldRef + newRef + filePath (working tree: repositoryId + filePath + 'working-tree'). */
const keyOf = (c: { repositoryId: string; oldRef: string; newRef: string; filePath: string }) =>
    createHash('sha256').update(c.newRef === 'working-tree' ? c.repositoryId + c.filePath + 'working-tree' : c.repositoryId + c.oldRef + c.newRef + c.filePath, 'utf8').digest('hex');

const mockContextA: DiffCommentContext = {
    repositoryId: 'repo-1',
    oldRef: 'abc123',
    newRef: 'def456',
    filePath: 'src/index.ts',
};

/** The real storage key of mockContextA, hashed with Node's crypto rather than a stand-in. */
const STORAGE_KEY = keyOf(mockContextA);

const mockContextB: DiffCommentContext = {
    repositoryId: 'repo-1',
    oldRef: 'aaa111',
    newRef: 'bbb222',
    filePath: 'src/other.ts',
};

const mockSelection: DiffCommentSelection = {
    diffLineStart: 1,
    diffLineEnd: 3,
    side: 'added',
    startColumn: 0,
    endColumn: 10,
};

function makeComment(overrides: Partial<DiffComment> = {}): DiffComment {
    return {
        id: 'comment-1',
        context: mockContextA,
        selection: mockSelection,
        selectedText: 'hello world',
        comment: 'This needs review',
        status: 'open',
        createdAt: '2024-01-01T00:00:00.000Z',
        updatedAt: '2024-01-01T00:00:00.000Z',
        ...overrides,
    };
}

// ============================================================================
// WebSocket Mock
// ============================================================================

type WsListener = (event: any) => void;

class MockWebSocket {
    static instances: MockWebSocket[] = [];
    private listeners: Record<string, WsListener[]> = {};
    sent: string[] = [];
    closed = false;

    constructor(public url: string) {
        MockWebSocket.instances.push(this);
    }

    addEventListener(type: string, handler: WsListener): void {
        if (!this.listeners[type]) this.listeners[type] = [];
        this.listeners[type].push(handler);
    }

    send(data: string): void {
        this.sent.push(data);
    }

    close(): void {
        this.closed = true;
    }

    /** Emit an event to all registered listeners. */
    emit(type: string, event: any): void {
        for (const handler of this.listeners[type] ?? []) {
            handler(event);
        }
    }
}

// ============================================================================
// Setup / Teardown
// ============================================================================

describe('useDiffComments', () => {
    let fetchMock: ReturnType<typeof vi.fn>;

    beforeEach(() => {
        MockWebSocket.instances = [];
        vi.stubGlobal('WebSocket', MockWebSocket);


        fetchMock = vi.fn();
        vi.stubGlobal('fetch', fetchMock);
        for (const fn of Object.values(comments)) {fn.mockReset();}
        comments.listAll.mockResolvedValue([]);
    });

    afterEach(() => {
        vi.unstubAllGlobals();
        vi.clearAllMocks();
    });

    // ── 1. returns empty state when context is null ──────────────────

    it('returns empty state when context is null', async () => {
        const { result } = renderHook(() => useDiffComments('ws-1', null));

        await waitFor(() => {
            expect(result.current.loading).toBe(false);
        });

        expect(result.current.comments).toEqual([]);
        expect(comments.listAll).not.toHaveBeenCalled();
    });

    // ── 2. fetches comments on mount ─────────────────────────────────

    it('fetches comments on mount', async () => {
        const comment = makeComment();
        comments.listAll.mockResolvedValue([comment]);

        const { result } = renderHook(() => useDiffComments('ws-1', mockContextA));

        await waitFor(() => expect(result.current.loading).toBe(false));

        expect(result.current.comments).toHaveLength(1);
        expect(result.current.comments[0].id).toBe('comment-1');
        expect(comments.listAll).toHaveBeenCalledWith('ws-1', 'diff', expect.objectContaining({ oldRef: 'abc123', newRef: 'def456' }));
    });

    // ── 3. re-fetches when context changes ───────────────────────────

    it('re-fetches when context changes', async () => {
        const { rerender } = renderHook(
            (ctx: DiffCommentContext) => useDiffComments('ws-1', ctx),
            { initialProps: mockContextA }
        );

        await waitFor(() => expect(comments.listAll.mock.calls.length).toBeGreaterThan(0));
        const firstCount = comments.listAll.mock.calls.length;

        rerender(mockContextB);

        await waitFor(() => expect(comments.listAll.mock.calls.length).toBeGreaterThan(firstCount));

        // Both ranges should have been read
        const ranges = comments.listAll.mock.calls.map(c => [c[1], c[2].oldRef, c[2].newRef]);
        expect(ranges).toContainEqual(['diff', 'abc123', 'def456']);
        expect(ranges).toContainEqual(['diff', 'aaa111', 'bbb222']);
    });

    // ── 4. addComment posts and appends to state ─────────────────────

    it('addComment posts and appends to state', async () => {
        const newComment = makeComment({ id: 'new-1', comment: 'New comment' });
        comments.create.mockResolvedValueOnce(newComment);

        const { result } = renderHook(() => useDiffComments('ws-1', mockContextA));
        await waitFor(() => expect(result.current.loading).toBe(false));

        await act(async () => {
            await result.current.addComment(mockSelection, 'hello world', 'New comment');
        });

        expect(result.current.comments).toHaveLength(1);
        expect(result.current.comments[0].id).toBe('new-1');

        // The create request carries context + selection
        expect(comments.create).toHaveBeenCalledTimes(1);
        const [ws, kind, key, body] = comments.create.mock.calls[0];
        expect([ws, kind, key]).toEqual(['ws-1', 'diff', undefined]);
        expect(body.context).toEqual(mockContextA);
        expect(body.selection).toEqual(mockSelection);
        expect(body.selectedText).toBe('hello world');
        expect(body.comment).toBe('New comment');
    });

    // ── 5. resolveComment patches status to resolved ─────────────────

    it('resolveComment patches status to resolved', async () => {
        const comment = makeComment();
        const resolved = { ...comment, status: 'resolved' as const };
        comments.listAll.mockResolvedValueOnce([comment]);
        comments.update.mockResolvedValueOnce(resolved);

        const { result } = renderHook(() => useDiffComments('ws-1', mockContextA));
        await waitFor(() => expect(result.current.loading).toBe(false));

        await act(async () => {
            await result.current.resolveComment('comment-1');
        });

        expect(result.current.comments[0].status).toBe('resolved');
        expect(comments.update).toHaveBeenCalledWith('ws-1', 'diff', STORAGE_KEY, 'comment-1', { status: 'resolved' });
    });

    // ── 6. unresolveComment patches status to open ───────────────────

    it('unresolveComment patches status to open', async () => {
        const comment = makeComment({ status: 'resolved' });
        const unresolved = { ...comment, status: 'open' as const };
        comments.listAll.mockResolvedValueOnce([comment]);
        comments.update.mockResolvedValueOnce(unresolved);

        const { result } = renderHook(() => useDiffComments('ws-1', mockContextA));
        await waitFor(() => expect(result.current.loading).toBe(false));

        await act(async () => {
            await result.current.unresolveComment('comment-1');
        });

        expect(result.current.comments[0].status).toBe('open');
        expect(comments.update).toHaveBeenCalledWith('ws-1', 'diff', STORAGE_KEY, 'comment-1', { status: 'open' });
    });

    // ── 7. deleteComment removes comment from state ──────────────────

    it('deleteComment removes comment from state', async () => {
        const comment = makeComment();
        comments.listAll.mockResolvedValueOnce([comment]);
        comments.delete.mockResolvedValueOnce(undefined);

        const { result } = renderHook(() => useDiffComments('ws-1', mockContextA));
        await waitFor(() => expect(result.current.loading).toBe(false));

        await act(async () => {
            await result.current.deleteComment('comment-1');
        });

        expect(result.current.comments).toHaveLength(0);
        expect(comments.delete).toHaveBeenCalledWith('ws-1', 'diff', STORAGE_KEY, 'comment-1');
    });

    // ── 8. askAI sets aiLoadingIds during request ────────────────────

    it('askAI sets aiLoadingIds during request', async () => {
        const comment = makeComment();
        let resolveAsk!: (val: any) => void;
        const askPromise = new Promise(resolve => { resolveAsk = resolve; });

        comments.listAll.mockResolvedValueOnce([comment]);
        comments.askAI.mockReturnValueOnce(askPromise);

        const { result } = renderHook(() => useDiffComments('ws-1', mockContextA));
        await waitFor(() => expect(result.current.loading).toBe(false));

        // Start askAI without awaiting
        act(() => {
            void result.current.askAI('comment-1');
        });

        await waitFor(() => expect(result.current.aiLoadingIds.has('comment-1')).toBe(true));

        // Resolve the AI request
        await act(async () => {
            resolveAsk({ aiResponse: 'AI says hello' });
            await new Promise(r => setTimeout(r, 0));
        });

        await waitFor(() => expect(result.current.aiLoadingIds.has('comment-1')).toBe(false));
    });

    // ── 9. askAI stores error on failure ─────────────────────────────

    it('askAI stores error on failure', async () => {
        const comment = makeComment();
        comments.listAll.mockResolvedValueOnce([comment]);
        comments.askAI.mockRejectedValueOnce(new Error('AI request failed'));

        const { result } = renderHook(() => useDiffComments('ws-1', mockContextA));
        await waitFor(() => expect(result.current.loading).toBe(false));

        await act(async () => {
            await result.current.askAI('comment-1');
        });

        expect(result.current.aiErrors.get('comment-1')).toBeDefined();
        expect(result.current.aiLoadingIds.has('comment-1')).toBe(false);
    });

    // ── 10. clearAiError removes error entry ──────────────────────────

    it('clearAiError removes error entry', async () => {
        const comment = makeComment();
        comments.listAll.mockResolvedValueOnce([comment]);
        comments.askAI.mockRejectedValueOnce(new Error('AI request failed'));

        const { result } = renderHook(() => useDiffComments('ws-1', mockContextA));
        await waitFor(() => expect(result.current.loading).toBe(false));

        await act(async () => { await result.current.askAI('comment-1'); });
        expect(result.current.aiErrors.size).toBe(1);

        act(() => { result.current.clearAiError('comment-1'); });
        expect(result.current.aiErrors.size).toBe(0);
    });

    // ── 11. isEphemeral ───────────────────────────────────────────────

    it('isEphemeral is true when newRef is working-tree', () => {
        comments.listAll.mockResolvedValue([]);
        const ephemeralCtx: DiffCommentContext = { ...mockContextA, newRef: 'working-tree' };
        const { result } = renderHook(() => useDiffComments('ws-1', ephemeralCtx));
        expect(result.current.isEphemeral).toBe(true);
    });

    it('isEphemeral is false when newRef is not working-tree', () => {
        comments.listAll.mockResolvedValue([]);
        const { result } = renderHook(() => useDiffComments('ws-1', mockContextA));
        expect(result.current.isEphemeral).toBe(false);
    });

    it('isEphemeral is false when context is null', () => {
        const { result } = renderHook(() => useDiffComments('ws-1', null));
        expect(result.current.isEphemeral).toBe(false);
    });

    // ── 12. The server's comment change signal triggers a refresh ─────

    it('refreshes when the server signals a comment change in the workspace', async () => {
        comments.listAll.mockResolvedValue([]);

        const { result } = renderHook(() => useDiffComments('ws-1', mockContextA));
        await waitFor(() => expect(result.current.loading).toBe(false));

        const fetchCountBefore = comments.listAll.mock.calls.length;
        await act(async () => {
            emitServerChange('comments', ['ws-1']);
            await new Promise(r => setTimeout(r, 0));
        });

        await waitFor(() => expect(comments.listAll.mock.calls.length).toBeGreaterThan(fetchCountBefore));
    });

    it('does not refresh for a comment change in another workspace', async () => {
        comments.listAll.mockResolvedValue([]);

        renderHook(() => useDiffComments('ws-1', mockContextA));
        await waitFor(() => expect(comments.listAll.mock.calls.length).toBeGreaterThan(0));

        const fetchCountBefore = comments.listAll.mock.calls.length;
        act(() => { emitServerChange('comments', ['ws-2']); });

        // Allow a tick to pass; no extra read should have been triggered
        await new Promise(r => setTimeout(r, 20));
        expect(comments.listAll.mock.calls.length).toBe(fetchCountBefore);
    });

    it('stops listening for comment changes on unmount', async () => {
        comments.listAll.mockResolvedValue([]);

        const { unmount } = renderHook(() => useDiffComments('ws-1', mockContextA));
        expect(serverChangesFake.listeners.get('comments')?.size).toBe(1);
        unmount();
        expect(serverChangesFake.listeners.get('comments')?.size).toBe(0);
    });

    // ── 13. askAI handles async { taskId } response via pollTaskResult ─

    it('askAI merges aiResponse into comment state (sync path)', async () => {
        const comment = makeComment();
        comments.listAll.mockResolvedValueOnce([comment]);
        comments.askAI.mockResolvedValueOnce({ aiResponse: 'AI analysis' });

        const { result } = renderHook(() => useDiffComments('ws-1', mockContextA));
        await waitFor(() => expect(result.current.loading).toBe(false));

        await act(async () => {
            await result.current.askAI('comment-1');
        });

        expect(result.current.comments[0].aiResponse).toBe('AI analysis');
    });

    // ── 14. error state is set when fetch fails ────────────────────────

    it('sets error state when the read fails', async () => {
        comments.listAll.mockRejectedValue(new Error('read failed'));

        const { result } = renderHook(() => useDiffComments('ws-1', mockContextA));
        await waitFor(() => expect(result.current.loading).toBe(false));

        expect(result.current.error).toBeTruthy();
        expect(result.current.comments).toHaveLength(0);
    });

    // ── 16. copyAllCommentsAsPrompt copies all comments to clipboard ────

    it('copyAllCommentsAsPrompt copies all comments including resolved to clipboard', async () => {
        const writeTextMock = vi.fn().mockResolvedValue(undefined);
        vi.stubGlobal('navigator', { clipboard: { writeText: writeTextMock } });

        const open = makeComment({ id: 'c1', status: 'open', comment: 'Fix this', selectedText: 'foo()' });
        const resolved = makeComment({ id: 'c2', status: 'resolved', comment: 'Already done', selectedText: 'bar()' });
        comments.listAll.mockResolvedValue([open, resolved]);

        const { result } = renderHook(() => useDiffComments('ws-1', mockContextA));
        await waitFor(() => expect(result.current.loading).toBe(false));

        act(() => {
            result.current.copyAllCommentsAsPrompt();
        });

        expect(writeTextMock).toHaveBeenCalledOnce();
        const prompt: string = writeTextMock.mock.calls[0][0];
        expect(prompt).toContain('src/index.ts');
        expect(prompt).toContain('abc123');
        expect(prompt).toContain('def456');
        expect(prompt).toContain('Fix this');
        expect(prompt).toContain('Already done');
        expect(prompt).toContain('foo()');
        expect(prompt).toContain('bar()');
        expect(prompt).toContain('status: open');
        expect(prompt).toContain('status: resolved');
        expect(prompt).toContain('2 comment');
    });

    it('copyAllCommentsAsPrompt rejects when the clipboard write fails', async () => {
        vi.stubGlobal('navigator', { clipboard: { writeText: vi.fn().mockRejectedValue(new Error('denied')) } });
        comments.listAll.mockResolvedValue([makeComment({ id: 'c1', status: 'open', comment: 'Fix this' })]);

        const { result } = renderHook(() => useDiffComments('ws-1', mockContextA));
        await waitFor(() => expect(result.current.loading).toBe(false));

        await expect(result.current.copyAllCommentsAsPrompt()).rejects.toThrow('Could not copy to clipboard');
    });

    it('copyAllCommentsAsPrompt does nothing when there are no comments', async () => {
        const writeTextMock = vi.fn();
        vi.stubGlobal('navigator', { clipboard: { writeText: writeTextMock } });

        comments.listAll.mockResolvedValue([]);

        const { result } = renderHook(() => useDiffComments('ws-1', mockContextA));
        await waitFor(() => expect(result.current.loading).toBe(false));

        act(() => {
            result.current.copyAllCommentsAsPrompt();
        });

        expect(writeTextMock).not.toHaveBeenCalled();
    });

    it('copyAllCommentsAsPrompt uses "working tree changes" label for working-tree diffs', async () => {
        const writeTextMock = vi.fn().mockResolvedValue(undefined);
        vi.stubGlobal('navigator', { clipboard: { writeText: writeTextMock } });

        const wtContext: DiffCommentContext = {
            repositoryId: 'repo-1',
            filePath: 'src/index.ts',
            oldRef: 'INDEX',
            newRef: 'working-tree',
        };
        const comment = makeComment({ context: wtContext });
        comments.listAll.mockResolvedValue([comment]);

        const { result } = renderHook(() => useDiffComments('ws-1', wtContext));
        await waitFor(() => expect(result.current.loading).toBe(false));

        act(() => {
            result.current.copyAllCommentsAsPrompt();
        });

        expect(writeTextMock).toHaveBeenCalledOnce();
        const prompt: string = writeTextMock.mock.calls[0][0];
        expect(prompt).toContain('working tree changes');
    });

    it('copyAllCommentsAsPrompt for one comment matches the single-comment card prompt', async () => {
        const writeTextMock = vi.fn().mockResolvedValue(undefined);
        vi.stubGlobal('navigator', { clipboard: { writeText: writeTextMock } });

        const only = makeComment({ id: 'c1', context: mockContextA });
        comments.listAll.mockResolvedValue([only]);

        const { result } = renderHook(() => useDiffComments('ws-1', mockContextA));
        await waitFor(() => expect(result.current.loading).toBe(false));

        act(() => {
            result.current.copyAllCommentsAsPrompt();
        });

        expect(writeTextMock.mock.calls[0][0]).toBe(formatDiffCommentPrompt(only));
    });

    // ── 15. updateComment updates the comment in state ─────────────────

    it('updateComment replaces comment in state', async () => {
        const comment = makeComment();
        const updated = { ...comment, comment: 'Updated text' };
        comments.listAll.mockResolvedValueOnce([comment]);
        comments.update.mockResolvedValueOnce(updated);

        const { result } = renderHook(() => useDiffComments('ws-1', mockContextA));
        await waitFor(() => expect(result.current.loading).toBe(false));

        await act(async () => {
            await result.current.updateComment('comment-1', { comment: 'Updated text' });
        });

        expect(result.current.comments[0].comment).toBe('Updated text');
        expect(comments.update).toHaveBeenCalledWith('ws-1', 'diff', STORAGE_KEY, 'comment-1', { comment: 'Updated text' });
    });
});

// ============================================================================
// runRelocation tests
// ============================================================================

import type { DiffLine } from '../../../src/react/features/git/diff/UnifiedDiffViewer';
import { emitServerChange, serverChangesFake } from '../../helpers/server-changes';

function makeDiffLine(content: string, index: number): DiffLine {
    return { index, type: 'context', content };
}

/** djb2 hash — mirrors relocateDiffAnchor's hashText */
function hashText(text: string): string {
    let hash = 5381;
    for (let i = 0; i < text.length; i++) {
        hash = ((hash << 5) + hash) + text.charCodeAt(i);
        hash = hash & hash;
    }
    return Math.abs(hash).toString(36);
}

describe('useDiffComments — runRelocation', () => {
    let fetchMock: ReturnType<typeof vi.fn>;

    beforeEach(() => {
        MockWebSocket.instances = [];
        vi.stubGlobal('WebSocket', MockWebSocket);
        fetchMock = vi.fn();
        vi.stubGlobal('fetch', fetchMock);
        for (const fn of Object.values(comments)) {fn.mockReset();}
        comments.listAll.mockResolvedValue([]);
    });

    afterEach(() => {
        vi.unstubAllGlobals();
        vi.clearAllMocks();
    });

    // ── A. Comment without anchor is skipped ─────────────────────────

    it('skips comments without an anchor field', async () => {
        const comment = makeComment(); // no anchor
        comments.listAll.mockResolvedValue([comment]);

        const { result } = renderHook(() => useDiffComments('ws-1', mockContextA));
        await waitFor(() => expect(result.current.loading).toBe(false));

        await act(async () => {
            await result.current.runRelocation([makeDiffLine('+foo', 0)]);
        });

        // No PATCH should be issued and status should be unchanged
        expect(comments.update).not.toHaveBeenCalled();
        expect(result.current.comments[0].status).toBe('open');
    });

    // ── B. Anchor match at same index → no PATCH ────────────────────

    it('does not issue PATCH when relocated index equals current diffLineStart', async () => {
        const targetContent = '+const x = 1;';
        const comment = makeComment({
            selection: { diffLineStart: 0, diffLineEnd: 0, side: 'added', startColumn: 0, endColumn: 5 },
            anchor: {
                selectedText: 'const x = 1',
                contextBefore: '',
                contextAfter: '',
                originalLine: 0,
                textHash: hashText(targetContent),
            },
        });
        comments.listAll.mockResolvedValue([comment]);

        const { result } = renderHook(() => useDiffComments('ws-1', mockContextA));
        await waitFor(() => expect(result.current.loading).toBe(false));

        await act(async () => {
            // Line 0 has the target content → same index, no PATCH
            await result.current.runRelocation([makeDiffLine(targetContent, 0), makeDiffLine('+bar', 1)]);
        });

        expect(comments.update).not.toHaveBeenCalled();
    });

    // ── C. Anchor match at different index → PATCH fired ────────────

    it('issues PATCH and updates diffLineStart when relocated index differs', async () => {
        const targetContent = '+moved content here';
        const comment = makeComment({
            selection: { diffLineStart: 0, diffLineEnd: 0, side: 'added', startColumn: 0, endColumn: 5 },
            anchor: {
                selectedText: 'moved content',
                contextBefore: '',
                contextAfter: '',
                originalLine: 0,
                textHash: hashText(targetContent),
            },
        });
        const updated = { ...comment, selection: { ...comment.selection, diffLineStart: 2, diffLineEnd: 2 } };
        comments.listAll.mockResolvedValueOnce([comment]);
        comments.update.mockResolvedValueOnce(updated);

        const { result } = renderHook(() => useDiffComments('ws-1', mockContextA));
        await waitFor(() => expect(result.current.loading).toBe(false));

        await act(async () => {
            await result.current.runRelocation([
                makeDiffLine('+other line', 0),
                makeDiffLine('+another line', 1),
                makeDiffLine(targetContent, 2),
            ]);
        });

        expect(comments.update).toHaveBeenCalledTimes(1);
        const body = comments.update.mock.calls[0][4];
        expect(body.selection.diffLineStart).toBe(2);
    });

    // ── D. No match → sets status orphaned, no PATCH ─────────────────

    it('sets comment status to orphaned locally and does not issue PATCH when no match found', async () => {
        const comment = makeComment({
            anchor: {
                selectedText: 'completely removed',
                contextBefore: 'nonexistent',
                contextAfter: 'nonexistent',
                originalLine: 1,
                textHash: 'no-match-hash',
            },
        });
        comments.listAll.mockResolvedValue([comment]);

        const { result } = renderHook(() => useDiffComments('ws-1', mockContextA));
        await waitFor(() => expect(result.current.loading).toBe(false));

        await act(async () => {
            await result.current.runRelocation([
                makeDiffLine('+foo', 0),
                makeDiffLine('+bar', 1),
            ]);
        });

        expect(result.current.comments[0].status).toBe('orphaned');
        expect(comments.update).not.toHaveBeenCalled();
    });

    // ── E. Processes all comments in one call ─────────────────────────

    it('processes all anchored comments in a single runRelocation call', async () => {
        const contentA = '+line a content';
        const contentB = '+line b content';
        const commentA = makeComment({
            id: 'ca',
            selection: { diffLineStart: 5, diffLineEnd: 5, side: 'added', startColumn: 0, endColumn: 5 },
            anchor: {
                selectedText: 'line a content',
                contextBefore: '',
                contextAfter: '',
                originalLine: 5,
                textHash: hashText(contentA),
            },
        });
        const commentB = makeComment({
            id: 'cb',
            selection: { diffLineStart: 6, diffLineEnd: 6, side: 'added', startColumn: 0, endColumn: 5 },
            anchor: {
                selectedText: 'line b content',
                contextBefore: '',
                contextAfter: '',
                originalLine: 6,
                textHash: hashText(contentB),
            },
        });
        const updatedA = { ...commentA, selection: { ...commentA.selection, diffLineStart: 0, diffLineEnd: 0 } };
        const updatedB = { ...commentB, selection: { ...commentB.selection, diffLineStart: 1, diffLineEnd: 1 } };

        comments.listAll.mockResolvedValueOnce([commentA, commentB]);
        comments.update.mockResolvedValueOnce(updatedA).mockResolvedValueOnce(updatedB);

        const { result } = renderHook(() => useDiffComments('ws-1', mockContextA));
        await waitFor(() => expect(result.current.loading).toBe(false));

        await act(async () => {
            await result.current.runRelocation([
                makeDiffLine(contentA, 0),
                makeDiffLine(contentB, 1),
            ]);
        });

        expect(comments.update).toHaveBeenCalledTimes(2);
    });

    // ── resolveWithAI — batch resolve ────────────────────────────────

    it('resolveWithAI posts to comments/resolve endpoint and refreshes', async () => {
        // Initial read, then the refresh after resolve
        comments.listAll.mockResolvedValueOnce([makeComment()]).mockResolvedValueOnce([]);
        comments.resolve.mockResolvedValueOnce({ taskId: 'task-1', totalCount: 1 });
        // poll task (completed)
        fetchMock.mockResolvedValueOnce({ ok: true, json: async () => ({ task: { status: 'completed', result: {} } }) });

        const { result } = renderHook(() => useDiffComments('ws-1', mockContextA));
        await waitFor(() => expect(result.current.loading).toBe(false));

        let resolveResult: { totalCount: number } | undefined;
        await act(async () => {
            resolveResult = await result.current.resolveWithAI();
        });

        expect(resolveResult?.totalCount).toBe(1);

        // Verify the resolve request
        expect(comments.resolve).toHaveBeenCalledTimes(1);
        const [ws, kind, key, body] = comments.resolve.mock.calls[0];
        expect([ws, kind, key]).toEqual(['ws-1', 'diff', undefined]);
        expect(body.oldRef).toBe(mockContextA.oldRef);
        expect(body.newRef).toBe(mockContextA.newRef);
        expect(body.filePath).toBe(mockContextA.filePath);
        expect(body.diffContent).toBeUndefined();
    });

    it('resolveWithAI throws on error response', async () => {
        comments.listAll.mockResolvedValueOnce([makeComment()]);
        comments.resolve.mockRejectedValueOnce(new Error('No open comments'));

        const { result } = renderHook(() => useDiffComments('ws-1', mockContextA));
        await waitFor(() => expect(result.current.loading).toBe(false));

        await expect(
            act(async () => { await result.current.resolveWithAI(); })
        ).rejects.toThrow('No open comments');
    });

    // ── fixWithAI — single comment resolve ───────────────────────────

    it('fixWithAI posts to comments/resolve with commentId', async () => {
        // Initial read, then the refresh
        comments.listAll.mockResolvedValueOnce([makeComment()]).mockResolvedValueOnce([]);
        comments.resolve.mockResolvedValueOnce({ taskId: 'task-2' });
        // poll task (completed)
        fetchMock.mockResolvedValueOnce({ ok: true, json: async () => ({ task: { status: 'completed', result: {} } }) });

        const { result } = renderHook(() => useDiffComments('ws-1', mockContextA));
        await waitFor(() => expect(result.current.loading).toBe(false));

        await act(async () => {
            await result.current.fixWithAI('comment-1');
        });

        // Verify the resolve request names the comment
        expect(comments.resolve).toHaveBeenCalledTimes(1);
        const body = comments.resolve.mock.calls[0][3];
        expect(body.commentId).toBe('comment-1');
        expect(body.oldRef).toBe(mockContextA.oldRef);
        expect(body.newRef).toBe(mockContextA.newRef);
        expect(body.filePath).toBe(mockContextA.filePath);
        expect(body.diffContent).toBeUndefined();
    });

    it('fixWithAI sets and clears aiLoadingIds', async () => {
        let resolveAskAi: any;
        comments.listAll.mockResolvedValueOnce([makeComment()]);
        comments.resolve.mockImplementationOnce(() => new Promise((r) => { resolveAskAi = r; }));

        const { result } = renderHook(() => useDiffComments('ws-1', mockContextA));
        await waitFor(() => expect(result.current.loading).toBe(false));

        // Start fixWithAI (it will hang on the resolve request)
        let fixPromise: Promise<void>;
        act(() => {
            fixPromise = result.current.fixWithAI('comment-1');
        });

        // aiLoadingIds should include the comment
        await waitFor(() => {
            expect(result.current.aiLoadingIds.has('comment-1')).toBe(true);
        });

        // Answer the resolve request
        resolveAskAi!({ aiResponse: 'done' });
        await act(async () => { await fixPromise!; });

        expect(result.current.aiLoadingIds.has('comment-1')).toBe(false);
    });

    // ── copyResolvePrompt ────────────────────────────────────────────

    it('copyResolvePrompt copies prompt to clipboard', async () => {
        const writeTextMock = vi.fn().mockResolvedValue(undefined);
        vi.stubGlobal('navigator', { clipboard: { writeText: writeTextMock } });

        comments.listAll.mockResolvedValueOnce([makeComment()]);

        const { result } = renderHook(() => useDiffComments('ws-1', mockContextA));
        await waitFor(() => expect(result.current.loading).toBe(false));

        act(() => {
            result.current.copyResolvePrompt('the diff content');
        });

        expect(writeTextMock).toHaveBeenCalledTimes(1);
        const clipboard = writeTextMock.mock.calls[0][0];
        expect(clipboard).toContain('Diff Comment Resolution Request');
        expect(clipboard).toContain('the diff content');
        expect(clipboard).toContain('resolve_comment');
    });
});
