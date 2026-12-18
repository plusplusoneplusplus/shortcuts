/**
 * usePinnedThreads: reads this server's pinned chats (all projects, pinned
 * only, with detail), adds pinned sandbox threads from the Inbox's listings,
 * re-reads when a pin changes here, and unpins at once (back on failure).
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, renderHook, waitFor, cleanup } from '@testing-library/react';
import { create } from '@bufbuild/protobuf';
import { ChatKind, ChatListDetailSchema, ChatSchema } from '@plusplusoneplusplus/coc-api';
import { timestampFromDate } from '@bufbuild/protobuf/wkt';
import { sandboxThread as thread, ts } from '../../../helpers/sandbox-rpc';

const listChats = vi.fn();
const setChatPinned = vi.fn();
const setProjectThreadPinned = vi.fn();

vi.mock('../../../../src/react/api/rpc', async importOriginal => ({
    ...(await importOriginal<typeof import('../../../../src/react/api/rpc')>()),
    createRpcClient: () => ({ listChats }),
}));
vi.mock('../../../../src/react/api/chatUpdates', async importOriginal => ({
    ...(await importOriginal<typeof import('../../../../src/react/api/chatUpdates')>()),
    setChatPinned: (...args: unknown[]) => setChatPinned(...args),
}));
vi.mock('../../../../src/react/repos/repoGroupService', async importOriginal => ({
    ...(await importOriginal<typeof import('../../../../src/react/repos/repoGroupService')>()),
    setProjectThreadPinned: (...args: unknown[]) => setProjectThreadPinned(...args),
}));
vi.mock('../../../../src/react/api/serverChanges', () => ({
    subscribeServerChanges: () => () => {},
    serverChangesLive: () => true,
}));
vi.mock('../../../../src/react/api/cocClient', async importOriginal => ({
    ...(await importOriginal<typeof import('../../../../src/react/api/cocClient')>()),
    getSpaCocClient: () => ({ options: { baseUrl: '', apiBasePath: '/api', fetch: vi.fn() } }),
}));

import { usePinnedThreads } from '../../../../src/react/features/projects-shell/usePinnedThreads';
import { buildProjectSections, notifyThreadPinsChanged } from '../../../../src/react/features/projects-shell/projectsModel';

const projects = buildProjectSections([{ id: 'group-p', name: 'Payments', virtual: true }]).flatMap(s => s.projects);
const pinnedChat = (id: string, workspaceId: string, pinnedAt: string) => create(ChatSchema, {
    id, kind: ChatKind.THREAD, title: id,
    detail: create(ChatListDetailSchema, { workspaceId, status: 'completed', pinnedAt: timestampFromDate(new Date(pinnedAt)) }),
});

describe('usePinnedThreads', () => {
    beforeEach(() => {
        listChats.mockReset().mockResolvedValue({ chats: [pinnedChat('t1', 'group-p', '2026-12-12T08:00:00Z')] });
        setChatPinned.mockReset().mockResolvedValue({});
        setProjectThreadPinned.mockReset().mockResolvedValue(undefined);
    });
    afterEach(cleanup);

    it('reads pinned chats across projects and adds pinned sandbox threads, newest pin first', async () => {
        const sandboxes = [{ project: projects[0], links: [thread({ id: 'l1', title: 'Fix the build', pinnedAt: ts('2026-12-12T09:00:00Z') })] }];
        const { result } = renderHook(() => usePinnedThreads(projects, sandboxes));
        await waitFor(() => expect(result.current.threads).toHaveLength(2));
        expect(listChats).toHaveBeenCalledWith(expect.objectContaining({ allProjects: true, pinnedOnly: true, includeDone: true, includeDetail: true }));
        expect(result.current.threads.map(t => t.threadId)).toEqual(['sandbox:l1', 't1']);
    });

    it('reads again when a pin changes here', async () => {
        renderHook(() => usePinnedThreads(projects, []));
        await waitFor(() => expect(listChats).toHaveBeenCalledTimes(1));
        act(() => notifyThreadPinsChanged());
        await waitFor(() => expect(listChats).toHaveBeenCalledTimes(2));
    });

    it('unpins a chat at once, and a sandbox thread in its project until its listing is read again', async () => {
        const reload = vi.fn();
        const sandboxes = [{ project: projects[0], links: [thread({ id: 'l1', title: 'Fix the build', pinnedAt: ts('2026-12-12T09:00:00Z') })] }];
        const { result, rerender } = renderHook(({ listing }) => usePinnedThreads(projects, listing, reload), { initialProps: { listing: sandboxes } });
        await waitFor(() => expect(result.current.threads).toHaveLength(2));
        const [sandboxRow, chatRow] = result.current.threads;
        await act(() => result.current.unpin(chatRow));
        expect(setChatPinned).toHaveBeenCalledWith('t1', false);
        await act(() => result.current.unpin(sandboxRow));
        expect(setProjectThreadPinned).toHaveBeenCalledWith('group-p', 'sandbox:l1', false, undefined);
        expect(reload).toHaveBeenCalled();
        expect(result.current.threads.map(t => t.threadId)).not.toContain('sandbox:l1');
        // The listing read after the unpin no longer pins it.
        rerender({ listing: [{ project: projects[0], links: [thread({ id: 'l1', title: 'Fix the build' })] }] });
        expect(result.current.threads.map(t => t.threadId)).not.toContain('sandbox:l1');
    });

    it('puts a thread back when the server refuses the unpin', async () => {
        setChatPinned.mockRejectedValue(new Error('offline'));
        const { result } = renderHook(() => usePinnedThreads(projects, []));
        await waitFor(() => expect(result.current.threads).toHaveLength(1));
        await act(async () => { await expect(result.current.unpin(result.current.threads[0])).rejects.toThrow('offline'); });
        expect(result.current.threads.map(t => t.threadId)).toEqual(['t1']);
    });
});
