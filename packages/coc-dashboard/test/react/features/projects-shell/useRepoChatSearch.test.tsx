/** The repo page's search box asks the server, waits after typing and ignores late answers. */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, renderHook } from '@testing-library/react';

const search = vi.fn();
vi.mock('../../../../src/react/api/chatReads', () => ({ chatReads: () => ({ search }) }));
vi.mock('../../../../src/react/repos/cloneRegistry', () => ({ getCocClientForWorkspace: () => ({}) }));

import { useRepoChatSearch, REPO_CHAT_SEARCH_DEBOUNCE_MS } from '../../../../src/react/features/projects-shell/useRepoChatSearch';

const hit = (id: string, title: string) => ({ processId: id, processTitle: title, promptPreview: '', processStatus: 'completed', workspaceId: 'ws', startTime: '2026-01-01T00:00:00Z' });

describe('useRepoChatSearch', () => {
    beforeEach(() => {
        search.mockReset();
        vi.useFakeTimers();
    });
    afterEach(() => {
        vi.useRealTimers();
    });

    it('finds chats after a pause, one per chat', async () => {
        search.mockResolvedValue({ results: [hit('old1', 'Old chat'), hit('old1', 'Old chat')], total: 2 });
        const { result } = renderHook(({ q }) => useRepoChatSearch('ws', 'ws', q), { initialProps: { q: 'old' } });
        expect(result.current.searching).toBe(true);
        expect(search).not.toHaveBeenCalled();
        await act(async () => { await vi.advanceTimersByTimeAsync(REPO_CHAT_SEARCH_DEBOUNCE_MS); });
        expect(search.mock.calls[0][0]).toMatchObject({ q: 'old', workspace: 'ws' });
        expect(result.current.chats.map(c => c.summary.id)).toEqual(['old1']);
        expect(result.current.searching).toBe(false);
    });

    it('ignores a late answer for older text', async () => {
        const pending: Array<(value: unknown) => void> = [];
        search.mockImplementation(() => new Promise(resolve => { pending.push(resolve); }));
        const { result, rerender } = renderHook(({ q }) => useRepoChatSearch('ws', 'ws', q), { initialProps: { q: 'alpha' } });
        await act(async () => { await vi.advanceTimersByTimeAsync(REPO_CHAT_SEARCH_DEBOUNCE_MS); });
        rerender({ q: 'beta' });
        await act(async () => { await vi.advanceTimersByTimeAsync(REPO_CHAT_SEARCH_DEBOUNCE_MS); });
        expect(pending).toHaveLength(2);
        await act(async () => { pending[1]({ results: [hit('b', 'Beta')], total: 1 }); });
        await act(async () => { pending[0]({ results: [hit('a', 'Alpha')], total: 1 }); });
        expect(result.current.chats.map(c => c.summary.id)).toEqual(['b']);
    });

    it('reports an unreachable server and does not ask for text that is too short', async () => {
        search.mockRejectedValue(new Error('offline'));
        const { result, rerender } = renderHook(({ q }) => useRepoChatSearch('ws', 'ws', q), { initialProps: { q: 'a' } });
        await act(async () => { await vi.advanceTimersByTimeAsync(REPO_CHAT_SEARCH_DEBOUNCE_MS); });
        expect(search).not.toHaveBeenCalled();
        rerender({ q: 'ab' });
        await act(async () => { await vi.advanceTimersByTimeAsync(REPO_CHAT_SEARCH_DEBOUNCE_MS); });
        expect(result.current.error).toBe('offline');
    });
});
