/**
 * Tests for useSeenMap: merges the read state of several workspaces and
 * follows read/unread changes made elsewhere in the dashboard.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { renderHook, waitFor, act } from '@testing-library/react';

const fetchSeenMap = vi.fn();
vi.mock('../../../../src/react/hooks/preferences/seenStateApi', async importOriginal => ({
    ...await importOriginal<typeof import('../../../../src/react/hooks/preferences/seenStateApi')>(),
    fetchSeenMap: (...args: unknown[]) => fetchSeenMap(...args),
}));

import { emitServerChange } from '../../../helpers/server-changes';
import { useSeenMap } from '../../../../src/react/features/projects-shell/useSeenMap';

function emit(detail: unknown) {
    window.dispatchEvent(new CustomEvent('coc-group-chat-seen', { detail }));
}

describe('useSeenMap', () => {
    beforeEach(() => fetchSeenMap.mockReset());

    it('merges every workspace, and a failing one does not hide the others', async () => {
        fetchSeenMap.mockImplementation(async (id: string) => {
            if (id === 'bad') throw new Error('nope');
            return { [`${id}-chat`]: 'stamp' };
        });
        const { result } = renderHook(() => useSeenMap(['a', 'b', 'bad', 'a'], undefined));
        await waitFor(() => expect(result.current).toEqual({ 'a-chat': 'stamp', 'b-chat': 'stamp' }));
        expect(fetchSeenMap).toHaveBeenCalledTimes(3);
    });

    it('applies changes for its workspaces and server only', async () => {
        fetchSeenMap.mockResolvedValue({ c1: 'old' });
        const { result } = renderHook(() => useSeenMap(['a'], undefined));
        await waitFor(() => expect(result.current).toEqual({ c1: 'old' }));
        act(() => emit({ workspaceId: 'a', entries: [{ processId: 'c2', seenAt: 'new' }] }));
        act(() => emit({ workspaceId: 'other', entries: [{ processId: 'c3', seenAt: 'x' }] }));
        act(() => emit({ workspaceId: 'a', baseUrl: 'http://remote', entries: [{ processId: 'c4', seenAt: 'x' }] }));
        expect(result.current).toEqual({ c1: 'old', c2: 'new' });
        act(() => emit({ workspaceId: 'a', processId: 'c1' }));
        expect(result.current).toEqual({ c2: 'new' });
    });

    it('reloads when its server signals a chat change in its workspaces', async () => {
        fetchSeenMap.mockResolvedValue({ c1: 'old' });
        const { result } = renderHook(() => useSeenMap(['a'], 'http://remote'));
        await waitFor(() => expect(result.current).toEqual({ c1: 'old' }));
        fetchSeenMap.mockResolvedValue({ c1: 'read on the phone' });
        emitServerChange('chats', ['a'], ['c1'], 'http://other');
        emitServerChange('chats', ['b'], ['c9'], 'http://remote');
        emitServerChange('chats', ['a'], ['c1'], 'http://remote');
        await waitFor(() => expect(result.current).toEqual({ c1: 'read on the phone' }));
        expect(fetchSeenMap).toHaveBeenCalledTimes(2);
    });

    it('is null with no workspaces', () => {
        const { result } = renderHook(() => useSeenMap([], undefined));
        expect(result.current).toBeNull();
        expect(fetchSeenMap).not.toHaveBeenCalled();
    });
});
