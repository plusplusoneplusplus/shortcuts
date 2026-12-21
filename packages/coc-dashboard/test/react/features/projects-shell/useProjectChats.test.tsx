/**
 * Tests for the Projects look's chat list hook: a project lists its own chats
 * (the server moves member repos' chats into the project that owns the repo).
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, renderHook, waitFor } from '@testing-library/react';

const summaries = vi.fn();
vi.mock('../../../../src/react/repos/cloneRegistry', () => ({
    getCocClientForWorkspace: () => ({ processes: { summaries } }),
}));

import { serverChangesFake, emitServerChange } from '../../../helpers/server-changes';
import { useProjectChats, PROJECT_CHATS_LIMIT, PROJECT_CHATS_REFRESH_MS, PROJECT_CHATS_SIGNALLED_REFRESH_MS, PROJECT_CHATS_SIGNAL_GAP_MS } from '../../../../src/react/features/projects-shell/useProjectChats';
import { taskWorkspaceId, buildChats } from '../../../../src/react/features/projects-shell/projectsModel';

const own = [
    { id: 'g1', workspaceId: 'group-a', title: 'Group chat', startTime: '2026-01-03T00:00:00Z' },
    { id: 'm1', workspaceId: 'group-a', title: 'Moved member chat', startTime: '2026-01-01T00:00:00Z' },
    { id: 'm1t', workspaceId: 'group-a', parentProcessId: 'm1', title: 'Its thread', startTime: '2026-01-02T00:00:00Z' },
];

describe('useProjectChats', () => {
    beforeEach(() => {
        summaries.mockReset();
        summaries.mockResolvedValue({ summaries: own, total: own.length });
    });

    it('lists the project workspace chats in one query, threads under their chat', async () => {
        const { result } = renderHook(() => useProjectChats('group-a', 'group-a'));
        await waitFor(() => expect(result.current.chats.map(c => c.summary.id)).toEqual(['g1', 'm1']));
        expect(result.current.chats[1].threads.map(t => t.summary.id)).toEqual(['m1t']);
        expect(summaries).toHaveBeenCalledTimes(1);
        expect(summaries.mock.calls[0][0]).toEqual({ workspace: 'group-a', limit: PROJECT_CHATS_LIMIT });
        expect(result.current.truncated).toBe(false);
    });

    it('flags a list cut at the limit', async () => {
        summaries.mockResolvedValue({ summaries: own, total: 900 });
        const { result } = renderHook(() => useProjectChats('group-a', 'group-a'));
        await waitFor(() => expect(result.current.truncated).toBe(true));
    });

    it('reports a failed read', async () => {
        summaries.mockRejectedValue(new Error('gone'));
        const { result } = renderHook(() => useProjectChats('group-a', 'group-a'));
        await waitFor(() => expect(result.current.error).toBe('gone'));
        expect(result.current.chats).toEqual([]);
    });

    it('skips fetching without a project', () => {
        renderHook(() => useProjectChats(null, null));
        expect(summaries).not.toHaveBeenCalled();
    });
});

describe('useProjectChats on a slow server', () => {
    beforeEach(() => {
        summaries.mockReset();
        vi.useFakeTimers();
    });
    afterEach(() => {
        vi.useRealTimers();
    });

    function slowReads() {
        const reads: Array<{ signal: AbortSignal; resolve: (value: unknown) => void }> = [];
        summaries.mockImplementation((_query: unknown, options: { signal: AbortSignal }) => new Promise(resolve => {
            reads.push({ signal: options.signal, resolve });
        }));
        return reads;
    }

    it('keeps a read slower than the refresh interval and shows its chats', async () => {
        const reads = slowReads();
        const { result } = renderHook(() => useProjectChats('group-a', 'group-a'));
        expect(reads).toHaveLength(1);
        await act(async () => { await vi.advanceTimersByTimeAsync(PROJECT_CHATS_REFRESH_MS * 4); });
        // Refresh ticks during the read neither abort it nor start another.
        expect(reads).toHaveLength(1);
        expect(reads[0].signal.aborted).toBe(false);
        expect(result.current.loading).toBe(true);

        await act(async () => { reads[0].resolve({ summaries: own, total: own.length }); });
        expect(result.current.chats.map(c => c.summary.id)).toEqual(['g1', 'm1']);
        expect(result.current.loading).toBe(false);

        // Once the read is back, the next tick refreshes again.
        await act(async () => { await vi.advanceTimersByTimeAsync(PROJECT_CHATS_REFRESH_MS); });
        expect(reads).toHaveLength(2);
    });

    it('runs one more read for a manual refresh asked for during a read', async () => {
        const reads = slowReads();
        const { result } = renderHook(() => useProjectChats('group-a', 'group-a'));
        act(() => { result.current.refresh(); result.current.refresh(); });
        expect(reads).toHaveLength(1);
        await act(async () => { reads[0].resolve({ summaries: [], total: 0 }); });
        expect(reads).toHaveLength(2);
        expect(reads[0].signal.aborted).toBe(false);
    });

    it('is not loaded until the first read lands, then loaded even when empty', async () => {
        const reads = slowReads();
        const { result } = renderHook(() => useProjectChats('group-a', 'group-a'));
        await act(async () => { await vi.advanceTimersByTimeAsync(PROJECT_CHATS_REFRESH_MS * 2); });
        expect(result.current.loaded).toBe(false);
        expect(result.current.chats).toEqual([]);

        await act(async () => { reads[0].resolve({ summaries: [], total: 0 }); });
        expect(result.current.loaded).toBe(true);
        expect(result.current.chats).toEqual([]);
    });

    it('stays not loaded after a failed first read, and loads on retry', async () => {
        const reads: Array<{ resolve: (value: unknown) => void; reject: (err: Error) => void }> = [];
        summaries.mockImplementation(() => new Promise((resolve, reject) => { reads.push({ resolve, reject }); }));
        const { result } = renderHook(() => useProjectChats('group-a', 'group-a'));
        await act(async () => { reads[0].reject(new Error('timed out')); });
        expect(result.current.loaded).toBe(false);
        expect(result.current.error).toBe('timed out');

        act(() => { result.current.refresh(); });
        await act(async () => { reads[1].resolve({ summaries: own, total: own.length }); });
        expect(result.current.loaded).toBe(true);
        expect(result.current.error).toBeNull();
        expect(result.current.chats.map(c => c.summary.id)).toEqual(['g1', 'm1']);
    });

    it('never shows the previous project\'s list or error after a switch', async () => {
        const reads = slowReads();
        const seen: Array<{ id: string; loaded: boolean; chats: string[] }> = [];
        const { result, rerender } = renderHook(({ id }) => {
            const state = useProjectChats(id, id);
            seen.push({ id, loaded: state.loaded, chats: state.chats.map(c => c.summary.id) });
            return state;
        }, { initialProps: { id: 'group-a' } });
        await act(async () => { reads[0].resolve({ summaries: own, total: own.length }); });
        expect(result.current.loaded).toBe(true);

        seen.length = 0;
        rerender({ id: 'ws-1' });
        // Every render for the new project, the very first included, is unloaded and empty.
        expect(seen.length).toBeGreaterThan(0);
        expect(seen.every(s => s.id === 'ws-1' && !s.loaded && s.chats.length === 0)).toBe(true);
        expect(result.current.error).toBeNull();

        await act(async () => { reads[1].resolve({ summaries: [], total: 0 }); });
        expect(result.current.loaded).toBe(true);
        expect(result.current.chats).toEqual([]);
    });

    it('aborts the read when the project changes', async () => {
        const reads = slowReads();
        const { rerender } = renderHook(({ id }) => useProjectChats(id, id), { initialProps: { id: 'group-a' } });
        rerender({ id: 'ws-1' });
        expect(reads).toHaveLength(2);
        expect(reads[0].signal.aborted).toBe(true);
        expect(reads[1].signal.aborted).toBe(false);
    });
});

describe('taskWorkspaceId', () => {
    it('opens a chat or thread against its own workspace', () => {
        const chats = buildChats([...own, { id: 'x1', workspaceId: 'ws-1', title: 'Kept in repo', startTime: '2026-01-04T00:00:00Z' }] as never);
        expect(taskWorkspaceId(chats, 'x1', 'group-a')).toBe('ws-1');
        expect(taskWorkspaceId(chats, 'm1t', 'group-a')).toBe('group-a');
        expect(taskWorkspaceId(chats, 'missing', 'group-a')).toBe('group-a');
        expect(taskWorkspaceId(chats, null, 'group-a')).toBe('group-a');
    });
});

describe('useProjectChats behind the Admin dialog', () => {
    beforeEach(() => {
        summaries.mockReset();
        summaries.mockResolvedValue({ summaries: own, total: own.length });
        vi.useFakeTimers();
    });
    afterEach(() => {
        window.location.hash = '';
        vi.useRealTimers();
    });

    it('skips refresh ticks while Admin is open and resumes after it closes', async () => {
        renderHook(() => useProjectChats('group-a', 'group-a'));
        await act(async () => { await vi.advanceTimersByTimeAsync(0); });
        expect(summaries).toHaveBeenCalledTimes(1);
        window.location.hash = '#admin';
        await act(async () => { await vi.advanceTimersByTimeAsync(PROJECT_CHATS_REFRESH_MS * 3); });
        expect(summaries).toHaveBeenCalledTimes(1);
        window.location.hash = '#repos/group-a/project';
        // Closing Admin reads once for the ticks it skipped, then the interval goes on.
        act(() => { window.dispatchEvent(new HashChangeEvent('hashchange')); });
        expect(summaries).toHaveBeenCalledTimes(2);
        await act(async () => { await vi.advanceTimersByTimeAsync(PROJECT_CHATS_REFRESH_MS); });
        expect(summaries).toHaveBeenCalledTimes(3);
    });
});

describe('useProjectChats with server change signals', () => {
    beforeEach(() => {
        summaries.mockReset();
        summaries.mockResolvedValue({ summaries: own, total: own.length });
        vi.useFakeTimers();
    });
    afterEach(() => {
        serverChangesFake.reset();
        vi.useRealTimers();
    });

    it('re-reads on a chats signal and skips the short poll while signals are live', async () => {
        serverChangesFake.live = true;
        renderHook(() => useProjectChats('group-a', 'group-a'));
        await act(async () => { await vi.advanceTimersByTimeAsync(0); });
        expect(summaries).toHaveBeenCalledTimes(1);
        await act(async () => { await vi.advanceTimersByTimeAsync(PROJECT_CHATS_REFRESH_MS * 3); });
        expect(summaries).toHaveBeenCalledTimes(1);
        await act(async () => { emitServerChange('chats'); await vi.advanceTimersByTimeAsync(0); });
        expect(summaries).toHaveBeenCalledTimes(2);
        // Another workspace's chats are not this list's business.
        await act(async () => { emitServerChange('chats', ['group-b']); await vi.advanceTimersByTimeAsync(PROJECT_CHATS_SIGNAL_GAP_MS); });
        expect(summaries).toHaveBeenCalledTimes(2);
        // Its own workspace is; a burst right after a read waits for the gap and reads once.
        await act(async () => {
            emitServerChange('chats', ['group-a']);
            emitServerChange('chats', ['group-a', 'group-b']);
            await vi.advanceTimersByTimeAsync(PROJECT_CHATS_SIGNAL_GAP_MS);
        });
        expect(summaries).toHaveBeenCalledTimes(3);
        // A projects signal is not this list's business.
        await act(async () => { emitServerChange('projects'); await vi.advanceTimersByTimeAsync(PROJECT_CHATS_SIGNAL_GAP_MS); });
        expect(summaries).toHaveBeenCalledTimes(3);
        // The slow safety refresh still runs.
        await act(async () => { await vi.advanceTimersByTimeAsync(PROJECT_CHATS_SIGNALLED_REFRESH_MS); });
        expect(summaries).toHaveBeenCalledTimes(4);
    });

    it('keeps polling on the short interval while signals are not live', async () => {
        renderHook(() => useProjectChats('group-a', 'group-a'));
        await act(async () => { await vi.advanceTimersByTimeAsync(PROJECT_CHATS_REFRESH_MS * 2); });
        expect(summaries).toHaveBeenCalledTimes(3);
    });

    it('stops listening when unmounted', async () => {
        const { unmount } = renderHook(() => useProjectChats('group-a', 'group-a'));
        expect(serverChangesFake.listeners.get('chats')?.size).toBe(1);
        unmount();
        expect(serverChangesFake.listeners.get('chats')?.size).toBe(0);
    });
});
