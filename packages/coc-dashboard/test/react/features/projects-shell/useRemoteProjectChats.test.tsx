/**
 * Tests for the project's sandbox chat list hook on a slow server: refresh
 * ticks must not throw away a read that is still out, nor pile reads up.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, renderHook } from '@testing-library/react';

const listRemoteProjectChats = vi.fn();
vi.mock('../../../../src/react/repos/repoGroupService', () => ({
    applySandboxChat: vi.fn(),
    forgetRemoteProjectChat: vi.fn(),
    listRemoteProjectChats: (...args: unknown[]) => listRemoteProjectChats(...args),
    startRemoteProjectChat: vi.fn(),
    updateProjectThreads: vi.fn(),
    updateRepoGroup: vi.fn(),
}));
vi.mock('../../../../src/react/api/cocClient', () => ({
    getSpaCocClient: () => ({ servers: { list: vi.fn() }, request: vi.fn() }),
    getCocClientFor: () => ({ request: vi.fn() }),
    getSpaCocClientErrorMessage: (err: unknown, fallback: string) => (err instanceof Error ? err.message : fallback),
}));
vi.mock('../../../../src/react/features/chat/ChatDetail', () => ({ ChatDetail: () => null }));

import { serverChangesFake, emitServerChange } from '../../../helpers/server-changes';
import { REMOTE_CHATS_REFRESH_MS, REMOTE_CHATS_SIGNALLED_REFRESH_MS, useRemoteProjectChats } from '../../../../src/react/features/projects-shell/RemoteProjectChats';

function slowReads() {
    const reads: Array<{ resolve: (value: unknown) => void; reject: (err: unknown) => void }> = [];
    listRemoteProjectChats.mockImplementation(() => new Promise((resolve, reject) => { reads.push({ resolve, reject }); }));
    return reads;
}

describe('useRemoteProjectChats on a slow server', () => {
    beforeEach(() => {
        listRemoteProjectChats.mockReset();
        vi.useFakeTimers();
    });
    afterEach(() => {
        vi.useRealTimers();
    });

    it('keeps a read slower than the refresh interval and shows its chats', async () => {
        const reads = slowReads();
        const { result } = renderHook(() => useRemoteProjectChats('group-a', 'http://remote:4000'));
        expect(reads).toHaveLength(1);
        expect(listRemoteProjectChats).toHaveBeenCalledWith('group-a', 'http://remote:4000');
        await act(async () => { await vi.advanceTimersByTimeAsync(REMOTE_CHATS_REFRESH_MS * 4); });
        // Ticks during the read neither start more reads nor discard this one.
        expect(reads).toHaveLength(1);

        await act(async () => { reads[0].resolve([{ id: 'rc1' }]); });
        expect(result.current.chats).toEqual([{ id: 'rc1' }]);

        await act(async () => { await vi.advanceTimersByTimeAsync(REMOTE_CHATS_REFRESH_MS); });
        expect(reads).toHaveLength(2);
    });

    it('runs one more read for a reload asked for during a read', async () => {
        const reads = slowReads();
        const { result } = renderHook(() => useRemoteProjectChats('group-a'));
        act(() => { result.current.reload(); result.current.reload(); });
        expect(reads).toHaveLength(1);
        await act(async () => { reads[0].resolve([]); });
        expect(reads).toHaveLength(2);
    });

    it('reports a failed read and ignores a read for a project no longer shown', async () => {
        const reads = slowReads();
        const { result, rerender } = renderHook(({ id }) => useRemoteProjectChats(id), { initialProps: { id: 'group-a' } });
        await act(async () => { reads[0].reject(new Error('offline')); });
        expect(result.current.error).toBe('offline');

        await act(async () => { await vi.advanceTimersByTimeAsync(REMOTE_CHATS_REFRESH_MS); });
        expect(reads).toHaveLength(2);
        rerender({ id: 'group-b' });
        expect(reads).toHaveLength(3);
        await act(async () => { reads[1].resolve([{ id: 'stale' }]); });
        expect(result.current.chats).toBeNull();
        await act(async () => { reads[2].resolve([{ id: 'fresh' }]); });
        expect(result.current.chats).toEqual([{ id: 'fresh' }]);
    });
});

describe('useRemoteProjectChats shared between views', () => {
    beforeEach(() => {
        listRemoteProjectChats.mockReset();
        vi.useFakeTimers();
    });
    afterEach(() => {
        vi.useRealTimers();
    });

    it('runs one refresh loop for every view of the same project', async () => {
        listRemoteProjectChats.mockResolvedValue([{ id: 'rc1' }]);
        const first = renderHook(() => useRemoteProjectChats('group-a'));
        await act(async () => { await vi.advanceTimersByTimeAsync(0); });
        const second = renderHook(() => useRemoteProjectChats('group-a'));
        expect(second.result.current.chats).toEqual([{ id: 'rc1' }]);
        expect(listRemoteProjectChats).toHaveBeenCalledTimes(1);

        await act(async () => { await vi.advanceTimersByTimeAsync(REMOTE_CHATS_REFRESH_MS); });
        expect(listRemoteProjectChats).toHaveBeenCalledTimes(2);
        expect(first.result.current.chats).toEqual([{ id: 'rc1' }]);

        first.unmount();
        await act(async () => { await vi.advanceTimersByTimeAsync(REMOTE_CHATS_REFRESH_MS); });
        expect(listRemoteProjectChats).toHaveBeenCalledTimes(3);
        second.unmount();
        await act(async () => { await vi.advanceTimersByTimeAsync(REMOTE_CHATS_REFRESH_MS * 2); });
        expect(listRemoteProjectChats).toHaveBeenCalledTimes(3);
    });

    it('keeps separate loops for different projects', async () => {
        listRemoteProjectChats.mockResolvedValue([]);
        const a = renderHook(() => useRemoteProjectChats('group-a'));
        const b = renderHook(() => useRemoteProjectChats('group-b'));
        expect(listRemoteProjectChats.mock.calls.map(c => c[0])).toEqual(['group-a', 'group-b']);
        a.unmount();
        b.unmount();
    });
});

describe('useRemoteProjectChats with sandbox change signals', () => {
    beforeEach(() => {
        listRemoteProjectChats.mockReset();
        listRemoteProjectChats.mockResolvedValue([]);
        vi.useFakeTimers();
    });
    afterEach(() => {
        serverChangesFake.reset();
        vi.useRealTimers();
    });

    it('re-reads on a sandboxes signal, at most once per refresh interval, and polls slowly while live', async () => {
        serverChangesFake.live = true;
        const { unmount } = renderHook(() => useRemoteProjectChats('proj-sig'));
        await act(async () => { await vi.advanceTimersByTimeAsync(REMOTE_CHATS_REFRESH_MS * 3); });
        expect(listRemoteProjectChats).toHaveBeenCalledTimes(1);
        await act(async () => {
            emitServerChange('sandboxes');
            emitServerChange('sandboxes');
            await vi.advanceTimersByTimeAsync(0);
        });
        expect(listRemoteProjectChats).toHaveBeenCalledTimes(2);
        // A signal right after a read waits for the interval.
        await act(async () => { emitServerChange('sandboxes'); await vi.advanceTimersByTimeAsync(REMOTE_CHATS_REFRESH_MS - 1); });
        expect(listRemoteProjectChats).toHaveBeenCalledTimes(2);
        await act(async () => { await vi.advanceTimersByTimeAsync(1); });
        expect(listRemoteProjectChats).toHaveBeenCalledTimes(3);
        await act(async () => { await vi.advanceTimersByTimeAsync(REMOTE_CHATS_SIGNALLED_REFRESH_MS); });
        expect(listRemoteProjectChats).toHaveBeenCalledTimes(4);
        unmount();
        expect(serverChangesFake.listeners.get('sandboxes')?.size).toBe(0);
    });
});
