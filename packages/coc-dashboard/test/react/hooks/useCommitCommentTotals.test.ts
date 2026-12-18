/**
 * Verifies initial fetch, re-fetch on dependency change, the comment change subscription,
 * and silent failure on error. Fakes the comment totals read; change signals come from the server-changes shim.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, act, waitFor } from '@testing-library/react';
import { useCommitCommentTotals } from '../../../src/react/features/git/hooks/useCommitCommentTotals';
import { emitServerChange, serverChangesFake } from '../../helpers/server-changes';

/** CommentsApi.totals: (workspace, kind, { commits, status }) → totals by commit. */
const totals = vi.hoisted(() => vi.fn());
vi.mock('../../../src/react/api/comments', () => ({ commentsApi: () => ({ totals }) }));

// ============================================================================
// Setup / Teardown
// ============================================================================

describe('useCommitCommentTotals', () => {
    beforeEach(() => {
        totals.mockReset();
    });

    /** Helper: answer the open and the resolved totals reads */
    function mockOpenAndResolved(
        openTotals: Record<string, number>,
        resolvedTotals: Record<string, number>,
    ) {
        totals.mockImplementation(async (_ws: string, _kind: string, query: { status?: string }) => (
            query.status === 'open' ? openTotals : query.status === 'resolved' ? resolvedTotals : {}
        ));
    }

    // ── 1. returns empty map when no commits ─────────────────────────

    it('returns empty map when commitHashes is empty', async () => {
        const { result } = renderHook(() =>
            useCommitCommentTotals('ws-1', [])
        );
        await waitFor(() => {
            expect(result.current.size).toBe(0);
        });
        expect(totals).not.toHaveBeenCalled();
    });

    // ── 2. fetches totals on mount ───────────────────────────────────

    it('fetches open and resolved totals on mount and populates map', async () => {
        mockOpenAndResolved({ 'abc123': 3, 'def456': 0 }, { 'abc123': 1 });

        const { result } = renderHook(() =>
            useCommitCommentTotals('ws-1', ['abc123', 'def456'])
        );

        await waitFor(() => {
            expect(result.current.get('abc123')).toEqual({ open: 3, resolved: 1 });
        });

        // Zero-count entries should not be in the map
        expect(result.current.has('def456')).toBe(false);
    });

    it('makes two totals reads (open + resolved)', async () => {
        mockOpenAndResolved({ 'abc123': 1 }, {});

        renderHook(() => useCommitCommentTotals('ws-1', ['abc123']));

        await waitFor(() => expect(totals).toHaveBeenCalledTimes(2));

        expect(totals.mock.calls.map(c => c[2].status).sort()).toEqual(['open', 'resolved']);
        expect(totals).toHaveBeenCalledWith('ws-1', 'diff', { commits: ['abc123'], status: 'open' });
    });

    it('returns only resolved counts when open is zero', async () => {
        mockOpenAndResolved({}, { 'abc123': 2 });

        const { result } = renderHook(() =>
            useCommitCommentTotals('ws-1', ['abc123'])
        );

        await waitFor(() => {
            expect(result.current.get('abc123')).toEqual({ open: 0, resolved: 2 });
        });
    });

    // ── 3. A comment change signal re-fetches ───────

    it('re-fetches totals when the server signals a comment change in the workspace', async () => {
        mockOpenAndResolved({ 'abc123': 1 }, {});

        renderHook(() => useCommitCommentTotals('ws-1', ['abc123']));

        await waitFor(() => expect(totals).toHaveBeenCalledTimes(2));

        mockOpenAndResolved({ 'abc123': 2 }, { 'abc123': 1 });

        act(() => { emitServerChange('comments', ['ws-1']); });

        await waitFor(() => expect(totals).toHaveBeenCalledTimes(4));
    });

    // ── 4. A signal for another workspace is ignored ────────────

    it('does not re-fetch when the comment change signal names another workspace', async () => {
        mockOpenAndResolved({ 'abc123': 1 }, {});

        renderHook(() => useCommitCommentTotals('ws-1', ['abc123']));

        await waitFor(() => expect(totals).toHaveBeenCalledTimes(2));

        act(() => { emitServerChange('comments', ['ws-OTHER']); });

        // Should still be only 2 calls (open + resolved)
        expect(totals).toHaveBeenCalledTimes(2);
    });

    // ── 5. The change subscription ends on unmount ───────────────────

    it('stops listening for comment changes on unmount', async () => {
        totals.mockResolvedValue({});
        const { unmount } = renderHook(() => useCommitCommentTotals('ws-1', ['abc123']));
        expect(serverChangesFake.listeners.get('comments')?.size).toBe(1);
        unmount();
        expect(serverChangesFake.listeners.get('comments')?.size).toBe(0);
    });

    // ── 6. fetch error is handled silently ──────────────────────────

    it('handles a read error silently and returns empty map', async () => {
        totals.mockRejectedValue(new Error('network error'));

        const { result } = renderHook(() =>
            useCommitCommentTotals('ws-1', ['abc123'])
        );

        await waitFor(() => expect(totals).toHaveBeenCalled());

        expect(result.current.size).toBe(0);
    });
});
