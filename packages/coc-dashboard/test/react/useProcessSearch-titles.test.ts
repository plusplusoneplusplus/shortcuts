/**
 * useProcessSearch with title matches: the chats whose title has the query come first, then the message matches of
 * the other chats; the count and "load more" stay on the messages.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { renderHook, act, waitFor } from '@testing-library/react';
import {
    useProcessSearch,
    mergeTitleMatches,
    extraTitleMatches,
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

describe('extraTitleMatches', () => {
    it('counts only the title matches of chats with no message on the first page', () => {
        expect(extraTitleMatches([title('a'), title('b')], [message('b', 3), message('c', 1)])).toBe(1);
        expect(extraTitleMatches([], [message('c', 1)])).toBe(0);
        expect(extraTitleMatches([title('a')], [])).toBe(1);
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
        expect(searchTitles).toHaveBeenCalledWith({ q: 'Unique3', workspace: 'ws', limit: 50 }, expect.anything());
    });

    it('lists title matches first, each chat once, and pages only the messages', async () => {
        search.mockResolvedValueOnce(page([message('a', 2), message('c', 1)], 3));
        searchTitles.mockResolvedValue([title('a'), title('b')]);
        const { result } = renderHook(() => useProcessSearch('Unique3', { workspace: 'ws', debounceMs: 0, limit: 2 }));
        await waitFor(() => expect(result.current.results.map(r => r.processId)).toEqual(['a', 'b', 'c']));
        // 3 messages, plus b's title: a's title match is already counted by its message.
        expect(result.current.total).toBe(4);
        expect(result.current.hasMore).toBe(true);

        search.mockResolvedValueOnce(page([message('a', 7)], 3));
        act(() => result.current.loadMore());
        await waitFor(() => expect(result.current.hasMore).toBe(false));
        expect(search).toHaveBeenLastCalledWith(expect.objectContaining({ offset: 2 }), expect.anything());
        expect(searchTitles).toHaveBeenCalledTimes(1);
        expect(result.current.results.map(r => r.processId)).toEqual(['a', 'b', 'c']);
        expect(result.current.total).toBe(4);
    });

    it('keeps the message matches when the title search fails', async () => {
        search.mockResolvedValue(page([message('c', 1)], 1));
        searchTitles.mockRejectedValue(new Error('down'));
        const { result } = renderHook(() => useProcessSearch('Unique3', { workspace: 'ws', debounceMs: 0 }));
        await waitFor(() => expect(result.current.results.map(r => r.processId)).toEqual(['c']));
        expect(result.current.total).toBe(1);
        expect(result.current.error).toBeNull();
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
