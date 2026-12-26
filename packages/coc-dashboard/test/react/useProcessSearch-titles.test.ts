/**
 * useProcessSearch with title matches: the chats whose title has the query come first, then the message matches of
 * the other chats. The count is every title match plus every message match; "load more" pages the messages.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { renderHook, act, waitFor } from '@testing-library/react';
import {
    useProcessSearch,
    mergeTitleMatches,
    type ProcessSearchResult,
} from '../../src/react/processes/hooks/useProcessSearch';

const { search, searchTitles, client } = vi.hoisted(() => ({ search: vi.fn(), searchTitles: vi.fn(), client: {} }));

vi.mock('../../src/react/api/chatReads', () => ({
    chatReads: () => ({ search, searchTitles }),
}));

// One client for every render, so the search runs once per query.
vi.mock('../../src/react/repos/cloneRouting', () => ({
    useCocClient: () => client,
}));

const message = (processId: string, turnIndex: number): ProcessSearchResult => ({
    processId, turnIndex, role: 'user', snippet: `in <mark>${processId}</mark>`, rank: -1,
    processTitle: `Chat ${processId}`, promptPreview: '', processStatus: 'completed', processType: 'chat',
    workspaceId: 'ws', startTime: '2026-12-01T00:00:00.000Z',
});

const title = (processId: string): ProcessSearchResult => ({
    processId, role: '', snippet: '', rank: 0, processTitle: `Unique3 ${processId}`, promptPreview: '',
    processStatus: 'completed', processType: '', workspaceId: 'ws', startTime: '2026-12-01T00:00:00.000Z',
});

const page = (results: ProcessSearchResult[], total: number) => ({ results, total, query: 'Unique3', limit: 50, offset: 0 });

describe('mergeTitleMatches', () => {
    it('puts title matches first and drops the message matches of their chats', () => {
        const merged = mergeTitleMatches([title('a'), title('b')], [message('b', 3), message('c', 1), message('b', 5), message('d', 0)]);
        expect(merged.map(r => r.processId)).toEqual(['a', 'b', 'c', 'd']);
        expect(merged[1].snippet).toBe('');
        expect(merged[1].turnIndex).toBeUndefined();
    });

    it('answers the message matches unchanged when no title matched', () => {
        const messages = [message('c', 1)];
        expect(mergeTitleMatches([], messages)).toBe(messages);
    });

    it('answers the title matches when no message matched', () => {
        expect(mergeTitleMatches([title('a')], []).map(r => r.processId)).toEqual(['a']);
    });
});

describe('useProcessSearch with title matches', () => {
    beforeEach(() => {
        search.mockReset();
        searchTitles.mockReset();
    });

    it('shows a chat found only by its title, with a count of 1', async () => {
        search.mockResolvedValue(page([], 0));
        searchTitles.mockResolvedValue([title('a')]);
        const { result } = renderHook(() => useProcessSearch('Unique3', { workspace: 'ws', debounceMs: 0 }));
        await waitFor(() => expect(result.current.results.map(r => r.processId)).toEqual(['a']));
        expect(result.current.total).toBe(1);
        expect(result.current.hasMore).toBe(false);
        expect(searchTitles).toHaveBeenCalledWith({ q: 'Unique3', workspace: 'ws' }, expect.anything());
    });

    it('lists title matches first, each chat once, and pages only the messages', async () => {
        search.mockResolvedValueOnce(page([message('a', 2), message('c', 1)], 3));
        searchTitles.mockResolvedValue([title('a'), title('b')]);
        const { result } = renderHook(() => useProcessSearch('Unique3', { workspace: 'ws', debounceMs: 0, limit: 2 }));
        await waitFor(() => expect(result.current.results.map(r => r.processId)).toEqual(['a', 'b', 'c']));
        // 3 messages plus 2 titles, whichever page a title chat's messages are on.
        expect(result.current.total).toBe(5);
        expect(result.current.hasMore).toBe(true);

        search.mockResolvedValueOnce(page([message('a', 7)], 3));
        act(() => result.current.loadMore());
        await waitFor(() => expect(result.current.hasMore).toBe(false));
        expect(search).toHaveBeenLastCalledWith(expect.objectContaining({ offset: 2 }), expect.anything());
        expect(searchTitles).toHaveBeenCalledTimes(1);
        expect(result.current.results.map(r => r.processId)).toEqual(['a', 'b', 'c']);
        expect(result.current.total).toBe(5);
    });

    it('keeps the count and hides the title chat when its message is only on a later page', async () => {
        search.mockResolvedValueOnce(page([message('c', 1), message('d', 1)], 3));
        searchTitles.mockResolvedValue([title('a')]);
        const { result } = renderHook(() => useProcessSearch('Unique3', { workspace: 'ws', debounceMs: 0, limit: 2 }));
        await waitFor(() => expect(result.current.results.map(r => r.processId)).toEqual(['a', 'c', 'd']));
        expect(result.current.total).toBe(4);
        expect(result.current.hasMore).toBe(true);

        // The later page holds a's message: a stays once, first, and the count does not move.
        search.mockResolvedValueOnce(page([message('a', 4)], 3));
        act(() => result.current.loadMore());
        await waitFor(() => expect(result.current.hasMore).toBe(false));
        expect(result.current.results.map(r => r.processId)).toEqual(['a', 'c', 'd']);
        expect(result.current.results[0].turnIndex).toBeUndefined();
        expect(result.current.total).toBe(4);
    });

    it('shows and counts more than 50 title matches, beyond the message page size', async () => {
        const many = Array.from({ length: 60 }, (_, i) => title(`t${i}`));
        search.mockResolvedValue(page([message('m', 1)], 1));
        searchTitles.mockResolvedValue(many);
        const { result } = renderHook(() => useProcessSearch('Unique3', { workspace: 'ws', debounceMs: 0 }));
        await waitFor(() => expect(result.current.results).toHaveLength(61));
        expect(result.current.results.slice(0, 60).map(r => r.processId)).toEqual(many.map(t => t.processId));
        expect(result.current.results[60].processId).toBe('m');
        expect(result.current.total).toBe(61);
        expect(result.current.hasMore).toBe(false);
    });

    it('shows the error when the title search fails, as when the message search fails', async () => {
        search.mockResolvedValue(page([message('c', 1)], 1));
        searchTitles.mockRejectedValue(new Error('down'));
        const { result } = renderHook(() => useProcessSearch('Unique3', { workspace: 'ws', debounceMs: 0 }));
        await waitFor(() => expect(result.current.error).toBe('down'));
        expect(result.current.loading).toBe(false);
        expect(result.current.results).toEqual([]);
        expect(result.current.total).toBe(0);
    });

    it('asks no titles when a status or type filter is set, as the title search cannot apply it', async () => {
        search.mockResolvedValue(page([message('c', 1)], 1));
        const { result } = renderHook(() => useProcessSearch('Unique3', { workspace: 'ws', typeFilter: 'chat', debounceMs: 0 }));
        await waitFor(() => expect(result.current.results).toHaveLength(1));
        expect(searchTitles).not.toHaveBeenCalled();
    });

    it('shows nothing when neither a title nor a message matched', async () => {
        search.mockResolvedValue(page([], 0));
        searchTitles.mockResolvedValue([]);
        const { result } = renderHook(() => useProcessSearch('Unique3', { workspace: 'ws', debounceMs: 0 }));
        await waitFor(() => expect(searchTitles).toHaveBeenCalled());
        await waitFor(() => expect(result.current.loading).toBe(false));
        expect(result.current.results).toEqual([]);
        expect(result.current.total).toBe(0);
    });
});
