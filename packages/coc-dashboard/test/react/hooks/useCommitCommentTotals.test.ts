/**
 * Verifies initial fetch, re-fetch on dependency change, the comment change subscription,
 * and silent failure on error. Mocks fetch globally; change signals come from the server-changes shim.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, act, waitFor } from '@testing-library/react';
import { useCommitCommentTotals } from '../../../src/react/features/git/hooks/useCommitCommentTotals';
import { emitServerChange, serverChangesFake } from '../../helpers/server-changes';

// ============================================================================
// Setup / Teardown
// ============================================================================

describe('useCommitCommentTotals', () => {
    let fetchMock: ReturnType<typeof vi.fn>;

    beforeEach(() => {
        fetchMock = vi.fn();
        vi.stubGlobal('fetch', fetchMock);
    });

    afterEach(() => {
        vi.unstubAllGlobals();
        vi.clearAllMocks();
    });

    /** Helper: mock both open and resolved fetch responses */
    function mockOpenAndResolved(
        openTotals: Record<string, number>,
        resolvedTotals: Record<string, number>,
    ) {
        let callCount = 0;
        fetchMock.mockImplementation((url: string) => {
            callCount++;
            if (url.includes('status=open')) {
                return Promise.resolve({
                    ok: true,
                    json: async () => ({ totals: openTotals }),
                });
            }
            if (url.includes('status=resolved')) {
                return Promise.resolve({
                    ok: true,
                    json: async () => ({ totals: resolvedTotals }),
                });
            }
            return Promise.resolve({ ok: true, json: async () => ({ totals: {} }) });
        });
    }

    // ── 1. returns empty map when no commits ─────────────────────────

    it('returns empty map when commitHashes is empty', async () => {
        const { result } = renderHook(() =>
            useCommitCommentTotals('ws-1', [])
        );
        await waitFor(() => {
            expect(result.current.size).toBe(0);
        });
        expect(fetchMock).not.toHaveBeenCalled();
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

    it('makes two fetch calls (open + resolved)', async () => {
        mockOpenAndResolved({ 'abc123': 1 }, {});

        renderHook(() => useCommitCommentTotals('ws-1', ['abc123']));

        await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));

        const urls = fetchMock.mock.calls.map((c: any[]) => c[0] as string);
        expect(urls.some((u: string) => u.includes('status=open'))).toBe(true);
        expect(urls.some((u: string) => u.includes('status=resolved'))).toBe(true);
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

        await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));

        mockOpenAndResolved({ 'abc123': 2 }, { 'abc123': 1 });

        act(() => { emitServerChange('comments', ['ws-1']); });

        await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(4));
    });

    // ── 4. A signal for another workspace is ignored ────────────

    it('does not re-fetch when the comment change signal names another workspace', async () => {
        mockOpenAndResolved({ 'abc123': 1 }, {});

        renderHook(() => useCommitCommentTotals('ws-1', ['abc123']));

        await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));

        act(() => { emitServerChange('comments', ['ws-OTHER']); });

        // Should still be only 2 calls (open + resolved)
        expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    // ── 5. The change subscription ends on unmount ───────────────────

    it('stops listening for comment changes on unmount', async () => {
        fetchMock.mockResolvedValue({ ok: true, json: async () => ({}) });
        const { unmount } = renderHook(() => useCommitCommentTotals('ws-1', ['abc123']));
        expect(serverChangesFake.listeners.get('comments')?.size).toBe(1);
        unmount();
        expect(serverChangesFake.listeners.get('comments')?.size).toBe(0);
    });

    // ── 6. fetch error is handled silently ──────────────────────────

    it('handles fetch error silently and returns empty map', async () => {
        fetchMock.mockRejectedValue(new Error('network error'));

        const { result } = renderHook(() =>
            useCommitCommentTotals('ws-1', ['abc123'])
        );

        await waitFor(() => expect(fetchMock).toHaveBeenCalled());

        expect(result.current.size).toBe(0);
    });
});
