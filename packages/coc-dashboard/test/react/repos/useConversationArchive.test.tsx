/**
 * useConversationArchive — the chat header's Archive / Unarchive action. It
 * shares the chat list's archived set when a list provider is mounted, routes
 * to the owning workspace without one, and rolls back + reports a rejection.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { renderHook, act, waitFor } from '@testing-library/react';
import { type ReactNode } from 'react';

vi.mock('../../../src/react/queue/hooks/pinArchiveApi', () => ({
    pinProcess: vi.fn().mockResolvedValue(undefined),
    unpinProcess: vi.fn().mockResolvedValue(undefined),
    archiveProcess: vi.fn().mockResolvedValue(undefined),
    unarchiveProcess: vi.fn().mockResolvedValue(undefined),
    archiveProcesses: vi.fn().mockResolvedValue(undefined),
    unarchiveProcesses: vi.fn().mockResolvedValue(undefined),
}));

import { archiveProcess, unarchiveProcess } from '../../../src/react/queue/hooks/pinArchiveApi';
import { ChatPreferencesProvider, useChatPrefs } from '../../../src/react/contexts/ChatPreferencesContext';
import { useConversationArchive, type UseConversationArchiveOptions } from '../../../src/react/features/chat/hooks/useConversationPin';

const mockArchive = vi.mocked(archiveProcess);
const mockUnarchive = vi.mocked(unarchiveProcess);

function renderWithList(workspaceId: string, options: UseConversationArchiveOptions, listArchived: string[]) {
    const hook = renderHook(
        (props: UseConversationArchiveOptions) => ({ archive: useConversationArchive(props), list: useChatPrefs() }),
        {
            wrapper: ({ children }: { children: ReactNode }) => <ChatPreferencesProvider workspaceId={workspaceId}>{children}</ChatPreferencesProvider>,
            initialProps: options,
        },
    );
    act(() => {
        hook.result.current.list.dispatch({ type: 'SET_ALL', pinnedIds: [], archivedIds: listArchived, workspaceId });
    });
    return hook;
}

beforeEach(() => {
    vi.clearAllMocks();
    mockArchive.mockResolvedValue(undefined);
    mockUnarchive.mockResolvedValue(undefined);
});

describe('useConversationArchive', () => {
    it('is unavailable until the process is known, then reads the persisted state', () => {
        expect(renderHook(() => useConversationArchive({ processId: null, persistedArchived: undefined })).result.current.available).toBe(false);
        const { result } = renderHook(() => useConversationArchive({ processId: 'queue_a', persistedArchived: true }));
        expect(result.current.available).toBe(true);
        expect(result.current.isArchived).toBe(true);
    });

    it('archives through the list so the row moves to Archived at once', async () => {
        const { result } = renderWithList('ws-1', { processId: 'queue_a', persistedArchived: false }, []);
        act(() => { result.current.archive.toggleArchive(); });
        expect(result.current.archive.isArchived).toBe(true);
        expect(result.current.list.archivedChatIds.has('queue_a')).toBe(true);
        expect(mockArchive).toHaveBeenCalledWith('queue_a', 'ws-1');
        await waitFor(() => expect(result.current.archive.pending).toBe(false));
    });

    it('unarchives an archived chat', async () => {
        const { result } = renderWithList('ws-1', { processId: 'queue_a', persistedArchived: true }, ['queue_a']);
        act(() => { result.current.archive.toggleArchive(); });
        expect(result.current.list.archivedChatIds.has('queue_a')).toBe(false);
        expect(mockUnarchive).toHaveBeenCalledWith('queue_a', 'ws-1');
        await waitFor(() => expect(result.current.archive.pending).toBe(false));
    });

    it('follows an archive made from the list row', () => {
        const { result } = renderWithList('ws-1', { processId: 'queue_a', persistedArchived: false }, []);
        act(() => { result.current.list.archiveChat('queue_a'); });
        expect(result.current.archive.isArchived).toBe(true);
    });

    it('routes a remote clone / repo group list through its own workspace key', async () => {
        const key = 'remote:srv-1:group-xyz';
        const { result } = renderWithList(key, { processId: 'queue_a', workspaceId: 'ignored', persistedArchived: false }, []);
        act(() => { result.current.archive.toggleArchive(); });
        expect(mockArchive).toHaveBeenCalledWith('queue_a', key);
        await waitFor(() => expect(result.current.archive.pending).toBe(false));
    });

    it('uses the chat workspace when no list provider is mounted', async () => {
        const { result } = renderHook(() => useConversationArchive({ processId: 'queue_a', workspaceId: 'remote:srv-2:ws', persistedArchived: false }));
        act(() => { result.current.toggleArchive(); });
        expect(mockArchive).toHaveBeenCalledWith('queue_a', 'remote:srv-2:ws');
        await waitFor(() => expect(result.current.pending).toBe(false));
    });

    it('rolls back the header and the list and reports when the server refuses', async () => {
        mockArchive.mockRejectedValueOnce(new Error('nope'));
        const onError = vi.fn();
        const { result } = renderWithList('ws-1', { processId: 'queue_a', persistedArchived: false, onError }, []);
        act(() => { result.current.archive.toggleArchive(); });
        await waitFor(() => expect(onError).toHaveBeenCalledWith(expect.any(Error), true));
        expect(result.current.archive.isArchived).toBe(false);
        expect(result.current.list.archivedChatIds.has('queue_a')).toBe(false);
    });
});
