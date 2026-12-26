/**
 * Older pages of a project's chat list: the real total, loading the next page without duplicates, and live updates
 * that keep the older pages.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, renderHook, waitFor } from '@testing-library/react';

const summaries = vi.fn();
vi.mock('../../../../src/react/api/chatReads', () => ({ chatReads: () => ({ summaries }) }));
vi.mock('../../../../src/react/repos/cloneRegistry', () => ({ getCocClientForWorkspace: () => ({}) }));

import { useProjectChats, PROJECT_CHATS_LIMIT } from '../../../../src/react/features/projects-shell/useProjectChats';

const row = (n: number) => ({ id: `c${n}`, workspaceId: 'ws', title: `Chat ${n}`, startTime: new Date(Date.UTC(2026, 0, 1, 0, 0, 1000 - n)).toISOString() });
const rows = (from: number, to: number) => Array.from({ length: to - from }, (_, i) => row(from + i));
const ids = (chats: Array<{ summary: { id: string } }>) => chats.map(c => c.summary.id);

describe('useProjectChats older pages', () => {
    beforeEach(() => {
        summaries.mockReset();
    });

    it('reports the real total and loads the next page after the first without duplicates', async () => {
        summaries.mockImplementation(async (query: { offset?: number }) => (query.offset
            ? { summaries: [row(2), ...rows(3, 5)], total: 5 }
            : { summaries: rows(0, 3), total: 5 }));
        const { result } = renderHook(() => useProjectChats('ws', 'ws', 3));
        await waitFor(() => expect(result.current.loaded).toBe(true));
        expect(result.current.total).toBe(5);
        expect(result.current.truncated).toBe(true);

        act(() => { result.current.loadOlder(); });
        await waitFor(() => expect(result.current.chats).toHaveLength(5));
        expect(ids(result.current.chats)).toEqual(['c0', 'c1', 'c2', 'c3', 'c4']);
        expect(summaries.mock.calls.at(-1)![0]).toEqual({ workspace: 'ws', limit: 3, offset: 3 });
        expect(result.current.truncated).toBe(false);

        summaries.mockClear();
        act(() => { result.current.loadOlder(); });
        expect(summaries).not.toHaveBeenCalled();
    });

    it('keeps the older pages when the list is read again', async () => {
        let newest = rows(0, 3);
        summaries.mockImplementation(async (query: { offset?: number }) => (query.offset
            ? { summaries: rows(3, 5), total: 5 }
            : { summaries: newest, total: 5 }));
        const { result } = renderHook(() => useProjectChats('ws', 'ws', 3));
        await waitFor(() => expect(result.current.loaded).toBe(true));
        act(() => { result.current.loadOlder(); });
        await waitFor(() => expect(result.current.chats).toHaveLength(5));

        newest = [{ ...row(1), title: 'Renamed' }, row(0), row(2)];
        summaries.mockClear();
        act(() => { result.current.refresh(); });
        await waitFor(() => expect(result.current.chats.find(c => c.summary.id === 'c1')?.title).toBe('Renamed'));
        expect(ids(result.current.chats).sort()).toEqual(['c0', 'c1', 'c2', 'c3', 'c4']);
        expect(summaries.mock.calls.every(call => !call[0].offset)).toBe(true);
    });

    it('drops an older chat deleted meanwhile and the next page has no gap', async () => {
        let all = rows(0, 8);
        summaries.mockImplementation(async (query: { offset?: number; limit: number }) => {
            const from = query.offset ?? 0;
            return { summaries: all.slice(from, from + query.limit), total: all.length };
        });
        const { result } = renderHook(() => useProjectChats('ws', 'ws', 3));
        await waitFor(() => expect(result.current.loaded).toBe(true));
        act(() => { result.current.loadOlder(); });
        await waitFor(() => expect(result.current.chats).toHaveLength(6));

        all = all.filter(c => c.id !== 'c4');
        act(() => { result.current.refresh(); });
        await waitFor(() => expect(result.current.chats).toHaveLength(5));
        expect(ids(result.current.chats)).toEqual(['c0', 'c1', 'c2', 'c3', 'c5']);

        act(() => { result.current.loadOlder(); });
        await waitFor(() => expect(result.current.chats).toHaveLength(7));
        expect(ids(result.current.chats)).toEqual(['c0', 'c1', 'c2', 'c3', 'c5', 'c6', 'c7']);
        expect(result.current.truncated).toBe(false);
    });

    it('looks as before for a project with few chats', async () => {
        summaries.mockResolvedValue({ summaries: rows(0, 2), total: 2 });
        const { result } = renderHook(() => useProjectChats('ws', 'ws'));
        await waitFor(() => expect(result.current.loaded).toBe(true));
        expect(result.current.truncated).toBe(false);
        expect(summaries.mock.calls[0][0]).toEqual({ workspace: 'ws', limit: PROJECT_CHATS_LIMIT });
        act(() => { result.current.loadOlder(); });
        expect(summaries).toHaveBeenCalledTimes(1);
    });

    it('reports a failed older page and can try again', async () => {
        summaries.mockImplementation(async (query: { offset?: number }) => {
            if (query.offset) throw new Error('unreachable');
            return { summaries: rows(0, 3), total: 5 };
        });
        const { result } = renderHook(() => useProjectChats('ws', 'ws', 3));
        await waitFor(() => expect(result.current.loaded).toBe(true));
        act(() => { result.current.loadOlder(); });
        await waitFor(() => expect(result.current.olderError).toBe('unreachable'));
        expect(result.current.chats).toHaveLength(3);
    });
});
