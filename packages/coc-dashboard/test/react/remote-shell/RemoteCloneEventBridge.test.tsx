/* @vitest-environment jsdom */
/**
 * Tests for useRemoteCloneEvents — the global-event socket fan-out to online
 * remote clones that keeps remote task rows transitioning RUNNING → COMPLETED.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { renderHook } from '@testing-library/react';

const { mockUseRepos, connectSpy, sockets } = vi.hoisted(() => ({
    mockUseRepos: vi.fn(),
    connectSpy: vi.fn(),
    sockets: new Map<string, { close: ReturnType<typeof vi.fn>; opts: any; send: ReturnType<typeof vi.fn> }>(),
}));

vi.mock('../../../src/react/contexts/ReposContext', () => ({
    useRepos: () => mockUseRepos(),
}));

vi.mock('../../../src/react/api/cocClient', () => ({
    getSpaCocClient: vi.fn(() => ({})),
    getCocClientFor: (baseUrl: string) => ({
        events: {
            connect: (opts: any) => {
                connectSpy(baseUrl, opts);
                const close = vi.fn();
                const send = vi.fn();
                sockets.set(baseUrl, { close, opts, send });
                return { close, send };
            },
        },
    }),
}));

import { useRemoteCloneEvents } from '../../../src/react/features/remote-shell/RemoteCloneEventBridge';
import { getRemoteSocketState } from '../../../src/react/features/remote-shell/remoteConnectionStatus';

import { publishDashboardTopology } from '../../../src/react/shared/dashboard-discovery/topology';
import { buildRemoteCloneKey } from '../../../src/react/repos/cloneIdentity';

function remoteRepo(id: string, baseUrl: string, connection: string) {
    return {
        workspace: {
            id,
            baseUrl,
            remote: {
                baseUrl,
                serverId: `srv-${baseUrl}`,
                serverLabel: 'Server',
                offline: connection !== 'online',
                connection,
                queue: 'idle',
            },
        },
    } as any;
}

function localRepo(id: string) {
    return { workspace: { id } } as any;
}

describe('useRemoteCloneEvents', () => {
    it('serves topology on the existing remote-owner socket and keeps requests out of global events', () => {
        const repo = remoteRepo('w1', 'http://127.0.0.1:5000', 'online');
        const selected = buildRemoteCloneKey(repo.workspace.remote.serverId, 'w1');
        publishDashboardTopology(selected, [repo.workspace]);
        mockUseRepos.mockReturnValue({ repos: [repo] });
        const onMessage = vi.fn();
        const listener = vi.fn();
        window.addEventListener('coc-remote-ws-message', listener);
        const { unmount } = renderHook(() => useRemoteCloneEvents(onMessage, selected));
        const socket = sockets.get(repo.workspace.baseUrl)!;
        socket.opts.onOpen();
        const capability = socket.send.mock.lastCall![0];
        expect(capability).toEqual(expect.objectContaining({ type: 'dashboard-discovery-capability', workspaceId: 'w1' }));
        socket.opts.onMessage({ type: 'dashboard-workspaces-request', request: {
            id: 'req', workspaceId: 'w1', revision: capability.revision,
        } });
        expect(socket.send.mock.lastCall![0]).toEqual({ type: 'dashboard-workspaces-result', reply: {
            id: 'req', ok: true, workspaces: [expect.objectContaining({ workspaceId: 'w1', online: true })],
        } });
        expect(onMessage).not.toHaveBeenCalled();
        expect(listener).not.toHaveBeenCalled();
        expect(connectSpy).toHaveBeenCalledOnce();
        unmount();
        expect(socket.send).toHaveBeenLastCalledWith({ type: 'dashboard-discovery-clear' });
        window.removeEventListener('coc-remote-ws-message', listener);
        publishDashboardTopology(null, []);
    });

    beforeEach(() => {
        vi.clearAllMocks();
        sockets.clear();
        mockUseRepos.mockReturnValue({ repos: [] });
    });

    it('opens one socket per online remote clone (local repos ignored)', () => {
        mockUseRepos.mockReturnValue({
            repos: [
                remoteRepo('w1', 'http://127.0.0.1:4000', 'online'),
                remoteRepo('w2', 'http://127.0.0.1:5000', 'online'),
                localRepo('local'),
            ],
        });
        renderHook(() => useRemoteCloneEvents(vi.fn()));
        expect(connectSpy).toHaveBeenCalledTimes(2);
        expect(connectSpy.mock.calls.map(c => c[0]).sort()).toEqual([
            'http://127.0.0.1:4000',
            'http://127.0.0.1:5000',
        ]);
    });

    it('dedupes multiple workspaces on the same server to a single socket', () => {
        mockUseRepos.mockReturnValue({
            repos: [
                remoteRepo('w1', 'http://127.0.0.1:4000', 'online'),
                remoteRepo('w2', 'http://127.0.0.1:4000', 'online'),
            ],
        });
        renderHook(() => useRemoteCloneEvents(vi.fn()));
        expect(connectSpy).toHaveBeenCalledTimes(1);
    });

    it('subscribes an online group owner even when no physical repository from that server is listed', () => {
        mockUseRepos.mockReturnValue({ repos: [],
            remoteGroupWorkspaces: [remoteRepo('group-only', 'https://group-owner.example', 'online').workspace] });
        renderHook(() => useRemoteCloneEvents(vi.fn()));
        expect(connectSpy).toHaveBeenCalledWith('https://group-owner.example', expect.any(Object));
    });

    it('skips clones that are not online (offline / connecting)', () => {
        mockUseRepos.mockReturnValue({
            repos: [
                remoteRepo('w1', 'http://127.0.0.1:4000', 'offline'),
                remoteRepo('w2', 'http://127.0.0.1:5000', 'connecting'),
            ],
        });
        renderHook(() => useRemoteCloneEvents(vi.fn()));
        expect(connectSpy).not.toHaveBeenCalled();
    });

    it('routes socket messages into the shared onMessage handler', () => {
        const onMessage = vi.fn();
        mockUseRepos.mockReturnValue({ repos: [remoteRepo('w1', 'http://127.0.0.1:4000', 'online')] });
        renderHook(() => useRemoteCloneEvents(onMessage));

        const msg = { type: 'process-updated', process: { id: 'p1', status: 'completed' } };
        sockets.get('http://127.0.0.1:4000')!.opts.onMessage(msg);
        expect(onMessage).toHaveBeenCalledWith(msg, 'http://127.0.0.1:4000');
    });

    it('emits the owner base URL with remote socket messages', () => {
        const listener = vi.fn();
        window.addEventListener('coc-remote-ws-message', listener);
        mockUseRepos.mockReturnValue({ repos: [remoteRepo('w1', 'http://127.0.0.1:4000', 'online')] });
        const { unmount } = renderHook(() => useRemoteCloneEvents(vi.fn()));

        const msg = { type: 'git-changed', workspaceId: 'w1' };
        sockets.get('http://127.0.0.1:4000')!.opts.onMessage(msg);

        expect(listener).toHaveBeenCalledTimes(1);
        expect((listener.mock.calls[0][0] as CustomEvent).detail).toEqual({
            message: msg,
            baseUrl: 'http://127.0.0.1:4000',
        });
        window.removeEventListener('coc-remote-ws-message', listener);
        unmount();
    });

    it('closes the socket when a clone goes offline', () => {
        mockUseRepos.mockReturnValue({ repos: [remoteRepo('w1', 'http://127.0.0.1:4000', 'online')] });
        const { rerender } = renderHook(() => useRemoteCloneEvents(vi.fn()));
        const close = sockets.get('http://127.0.0.1:4000')!.close;
        expect(close).not.toHaveBeenCalled();

        mockUseRepos.mockReturnValue({ repos: [remoteRepo('w1', 'http://127.0.0.1:4000', 'offline')] });
        rerender();
        expect(close).toHaveBeenCalledTimes(1);
    });

    it('opens a socket for a newly-online clone without tearing down stable ones', () => {
        mockUseRepos.mockReturnValue({ repos: [remoteRepo('w1', 'http://127.0.0.1:4000', 'online')] });
        const { rerender } = renderHook(() => useRemoteCloneEvents(vi.fn()));
        expect(connectSpy).toHaveBeenCalledTimes(1);
        const stableClose = sockets.get('http://127.0.0.1:4000')!.close;

        mockUseRepos.mockReturnValue({
            repos: [
                remoteRepo('w1', 'http://127.0.0.1:4000', 'online'),
                remoteRepo('w2', 'http://127.0.0.1:5000', 'online'),
            ],
        });
        rerender();
        expect(connectSpy).toHaveBeenCalledTimes(2); // only the new server
        expect(stableClose).not.toHaveBeenCalled(); // existing socket preserved
    });

    it('reports the live link to the connection dot store: open, dropped, and dropped when the server goes offline', () => {
        mockUseRepos.mockReturnValue({ repos: [remoteRepo('w1', 'http://127.0.0.1:4000', 'online')] });
        const { rerender } = renderHook(() => useRemoteCloneEvents(vi.fn()));
        const opts = sockets.get('http://127.0.0.1:4000')!.opts;
        // A first connect that fails before opening is not a drop.
        opts.onStatusChange('closed');
        expect(getRemoteSocketState('http://127.0.0.1:4000')).toBeUndefined();
        opts.onOpen();
        expect(getRemoteSocketState('http://127.0.0.1:4000')).toBe('open');
        opts.onStatusChange('closed');
        expect(getRemoteSocketState('http://127.0.0.1:4000')).toBe('dropped');
        opts.onOpen();
        expect(getRemoteSocketState('http://127.0.0.1:4000')).toBe('open');
        mockUseRepos.mockReturnValue({ repos: [remoteRepo('w1', 'http://127.0.0.1:4000', 'offline')] });
        rerender();
        expect(getRemoteSocketState('http://127.0.0.1:4000')).toBe('dropped');
    });

    it('closes every socket on unmount', () => {
        mockUseRepos.mockReturnValue({
            repos: [
                remoteRepo('w1', 'http://127.0.0.1:4000', 'online'),
                remoteRepo('w2', 'http://127.0.0.1:5000', 'online'),
            ],
        });
        const { unmount } = renderHook(() => useRemoteCloneEvents(vi.fn()));
        unmount();
        expect(sockets.get('http://127.0.0.1:4000')!.close).toHaveBeenCalledTimes(1);
        expect(sockets.get('http://127.0.0.1:5000')!.close).toHaveBeenCalledTimes(1);
    });

    it('no-ops when there are no remote clones', () => {
        mockUseRepos.mockReturnValue({ repos: [localRepo('a'), localRepo('b')] });
        renderHook(() => useRemoteCloneEvents(vi.fn()));
        expect(connectSpy).not.toHaveBeenCalled();
    });
});
