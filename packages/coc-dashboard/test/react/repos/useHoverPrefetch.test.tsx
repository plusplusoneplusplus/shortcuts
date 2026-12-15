/* @vitest-environment jsdom */
import { act, renderHook } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AppProvider, useApp } from '../../../src/react/contexts/AppContext';
import { QueueProvider, useQueue } from '../../../src/react/contexts/QueueContext';
import { HOVER_PREFETCH_DELAY_MS, resetHoverPrefetchForTests, useHoverPrefetch, useRepoHoverPrefetch } from '../../../src/react/repos/useHoverPrefetch';
vi.mock('../../../src/react/features/chat/repoChatRows', async (importOriginal) =>
    (await import('../../../test/helpers/repo-chat-list-rpc')).repoChatRowsViaClient(await importOriginal()));


const clients = vi.hoisted(() => ({ spa: null as any, byBaseUrl: new Map<string, any>() }));
vi.mock('../../../src/react/api/cocClient', async (importOriginal) => ({
    ...(await importOriginal<object>()),
    getSpaCocClient: () => clients.spa,
    getCocClientFor: (baseUrl: string) => clients.byBaseUrl.get(baseUrl),
}));

function wrapper({ children }: { children: ReactNode }) {
    return <AppProvider><QueueProvider>{children}</QueueProvider></AppProvider>;
}

function makeClient(baseUrl = '', status = 'completed') {
    return {
        options: { baseUrl },
        workspaces: { history: vi.fn().mockResolvedValue({ history: [{ id: 'queue_a', title: 'A' }], hasMore: true }) },
        processes: {
            get: vi.fn().mockResolvedValue({
                process: { id: 'queue_a', status, conversationTurns: [{ role: 'user', content: 'hi', turnIndex: 4, timeline: [] }] },
                history: { oldestTurnIndex: 4, hasMore: true, totalTurns: 5, historyRevision: 0 },
            }),
        },
    };
}

function render(client: ReturnType<typeof makeClient>, opts: { selected?: string; workspaceId?: string; selectionId?: string; disabled?: boolean } = {}) {
    const workspaceId = opts.workspaceId ?? 'ws-1';
    const selectionId = opts.selectionId ?? workspaceId;
    return renderHook(() => {
        const queue = useQueue();
        const app = useApp();
        const handlers = useHoverPrefetch()({ workspaceId, selectionId, client: client as any, disabled: opts.disabled });
        return { handlers, queue, app };
    }, { wrapper, initialProps: undefined }).result;
}

async function hover(result: ReturnType<typeof render>, rest = HOVER_PREFETCH_DELAY_MS) {
    act(() => result.current.handlers.onMouseEnter());
    await act(async () => { vi.advanceTimersByTime(rest); });
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
}

describe('useHoverPrefetch', () => {
    beforeEach(() => { vi.useFakeTimers(); resetHoverPrefetchForTests(); });
    afterEach(() => { vi.useRealTimers(); });

    it('seeds the chat list and the last open settled chat after the pointer rests', async () => {
        const client = makeClient();
        const result = render(client);
        act(() => result.current.queue.dispatch({ type: 'SELECT_QUEUE_TASK', id: 'queue_a', repoId: 'ws-1' }));
        await hover(result);
        expect(client.workspaces.history).toHaveBeenCalledWith('ws-1', { limit: 100, offset: 0 }, undefined);
        expect(client.processes.get).toHaveBeenCalledWith('queue_a', { workspace: 'ws-1', turnsLimit: 30 }, { priority: 'low' });
        expect(result.current.queue.state.repoHistoryMap?.['ws-1']).toMatchObject({ items: [{ id: 'queue_a' }], hasMore: true });
        expect(result.current.app.state.conversationCache['queue_a']).toMatchObject({ paged: true, turns: [{ content: 'hi' }] });
    });

    it('skips pass-by hovers, disabled targets and repeat hovers within the freshness window', async () => {
        const client = makeClient();
        const result = render(client);
        act(() => result.current.handlers.onMouseEnter());
        act(() => { vi.advanceTimersByTime(HOVER_PREFETCH_DELAY_MS - 1); });
        act(() => result.current.handlers.onMouseLeave());
        await act(async () => { vi.advanceTimersByTime(HOVER_PREFETCH_DELAY_MS); });
        expect(client.workspaces.history).not.toHaveBeenCalled();

        await hover(result);
        await hover(result);
        expect(client.workspaces.history).toHaveBeenCalledTimes(1);

        const disabledClient = makeClient();
        await hover(render(disabledClient, { workspaceId: 'ws-2', disabled: true }));
        expect(disabledClient.workspaces.history).not.toHaveBeenCalled();
    });

    it('never caches a running chat, and leaves remote chats to the visit', async () => {
        const running = makeClient('', 'running');
        const result = render(running);
        act(() => result.current.queue.dispatch({ type: 'SELECT_QUEUE_TASK', id: 'queue_a', repoId: 'ws-1' }));
        await hover(result);
        expect(result.current.app.state.conversationCache['queue_a']).toBeUndefined();

        const remote = makeClient('https://remote.test');
        const remoteResult = render(remote, { workspaceId: 'ws-r', selectionId: 'remote:srv:ws-r' });
        act(() => remoteResult.current.queue.dispatch({ type: 'SELECT_QUEUE_TASK', id: 'queue_a', repoId: 'remote:srv:ws-r' }));
        await hover(remoteResult);
        expect(remote.workspaces.history).toHaveBeenCalled();
        expect(remote.processes.get).not.toHaveBeenCalled();
    });
});

describe('useRepoHoverPrefetch', () => {
    beforeEach(() => { vi.useFakeTimers(); resetHoverPrefetchForTests(); });
    afterEach(() => { vi.useRealTimers(); clients.byBaseUrl.clear(); });

    function renderRepo(repo: any, disabled?: boolean) {
        return renderHook(() => ({ handlers: useRepoHoverPrefetch()(repo, disabled) }), { wrapper }).result;
    }

    it('routes a local clone to the page client and a remote clone to its server', async () => {
        clients.spa = makeClient();
        const remote = makeClient('https://remote.test');
        clients.byBaseUrl.set('https://remote.test', remote);
        await hover(renderRepo({ workspace: { id: 'ws-l', rootPath: '/r' } }) as any);
        expect(clients.spa.workspaces.history).toHaveBeenCalledWith('ws-l', expect.anything(), undefined);

        await hover(renderRepo({ workspace: { id: 'ws-r', rootPath: '/r', baseUrl: 'https://remote.test', remote: { serverId: 'srv' } } }) as any);
        expect(remote.workspaces.history).toHaveBeenCalledWith('ws-r', expect.anything(), undefined);
    });

    it('does nothing for a group pin (no repo) or a disabled entry', async () => {
        clients.spa = makeClient();
        await hover(renderRepo(undefined) as any);
        await hover(renderRepo({ workspace: { id: 'ws-l', rootPath: '/r' } }, true) as any);
        expect(clients.spa.workspaces.history).not.toHaveBeenCalled();
    });
});

describe('chatIdFromRouteSuffix', () => {
    it('reads the chat id from a remembered chats or activity route only', async () => {
        const { chatIdFromRouteSuffix } = await import('../../../src/react/repos/useHoverPrefetch');
        expect(chatIdFromRouteSuffix('/chats/queue_a')).toBe('queue_a');
        expect(chatIdFromRouteSuffix('/activity/queue_b?turn=3')).toBe('queue_b');
        expect(chatIdFromRouteSuffix('/chats')).toBeNull();
        expect(chatIdFromRouteSuffix('/git/abc')).toBeNull();
        expect(chatIdFromRouteSuffix('/chats/queue_a/ralph/x')).toBeNull();
        expect(chatIdFromRouteSuffix(undefined)).toBeNull();
    });
});
