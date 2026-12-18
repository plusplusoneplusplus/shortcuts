/**
 * Verifies initial fetch, re-fetch on dependency change, the comment change subscription,
 * and silent failure on error. Mocks fetch globally; change signals come from the server-changes shim.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, act, waitFor } from '@testing-library/react';
import { useFileCommentCounts } from '../../../src/react/features/git/hooks/useFileCommentCounts';
import { emitServerChange, serverChangesFake } from '../../helpers/server-changes';

// ============================================================================
// Setup / Teardown
// ============================================================================

describe('useFileCommentCounts', () => {
    let fetchMock: ReturnType<typeof vi.fn>;

    beforeEach(() => {
        fetchMock = vi.fn();
        vi.stubGlobal('fetch', fetchMock);
    });

    afterEach(() => {
        vi.unstubAllGlobals();
        vi.clearAllMocks();
    });

    // ── 1. returns empty map when refs are null ──────────────────────

    it('returns empty map when oldRef is null', async () => {
        const { result } = renderHook(() =>
            useFileCommentCounts('ws-1', null, 'def456')
        );
        await waitFor(() => {
            expect(result.current.size).toBe(0);
        });
        expect(fetchMock).not.toHaveBeenCalled();
    });

    it('returns empty map when newRef is null', async () => {
        const { result } = renderHook(() =>
            useFileCommentCounts('ws-1', 'abc123', null)
        );
        await waitFor(() => {
            expect(result.current.size).toBe(0);
        });
        expect(fetchMock).not.toHaveBeenCalled();
    });

    // ── 2. fetches counts on mount ───────────────────────────────────

    it('fetches counts on mount and populates map', async () => {
        fetchMock.mockResolvedValue({
            ok: true,
            json: async () => ({ counts: { 'key-a': 2, 'key-b': 0 } }),
        });

        const { result } = renderHook(() =>
            useFileCommentCounts('ws-1', 'abc123', 'def456')
        );

        await waitFor(() => {
            expect(result.current.get('key-a')).toBe(2);
        });

        // Zero-count entries should not be in the map
        expect(result.current.has('key-b')).toBe(false);
    });

    // ── 3. A comment change signal re-fetches ───────

    it('re-fetches counts when the server signals a comment change in the workspace', async () => {
        fetchMock.mockResolvedValue({
            ok: true,
            json: async () => ({ counts: { 'key-a': 1 } }),
        });

        renderHook(() => useFileCommentCounts('ws-1', 'abc123', 'def456'));

        await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));

        fetchMock.mockResolvedValue({
            ok: true,
            json: async () => ({ counts: { 'key-a': 2 } }),
        });

        act(() => { emitServerChange('comments', ['ws-1']); });

        await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    });

    // ── 4. A signal for another workspace is ignored ────────────

    it('does not re-fetch when the comment change signal names another workspace', async () => {
        fetchMock.mockResolvedValue({
            ok: true,
            json: async () => ({ counts: { 'key-a': 1 } }),
        });

        renderHook(() => useFileCommentCounts('ws-1', 'abc123', 'def456'));

        await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));

        act(() => { emitServerChange('comments', ['ws-OTHER']); });

        expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    // ── 5. The change subscription ends on unmount ───────────────────

    it('stops listening for comment changes on unmount', async () => {
        fetchMock.mockResolvedValue({ ok: true, json: async () => ({}) });
        const { unmount } = renderHook(() => useFileCommentCounts('ws-1', 'abc123', 'def456'));
        expect(serverChangesFake.listeners.get('comments')?.size).toBe(1);
        unmount();
        expect(serverChangesFake.listeners.get('comments')?.size).toBe(0);
    });

    // ── 6. fetch error is handled silently ──────────────────────────

    it('handles fetch error silently and returns empty map', async () => {
        fetchMock.mockRejectedValue(new Error('network error'));

        const { result } = renderHook(() =>
            useFileCommentCounts('ws-1', 'abc123', 'def456')
        );

        await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));

        expect(result.current.size).toBe(0);
    });
});
