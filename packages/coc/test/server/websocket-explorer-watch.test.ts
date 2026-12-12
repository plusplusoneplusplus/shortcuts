/**
 * Explorer live updates on ProcessWebSocketServer: watch-explorer /
 * unwatch-explorer reference counting, status replies, targeted
 * explorer-changed delivery, and isolation of Explorer sockets from the
 * general broadcast stream.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { ProcessWebSocketServer } from '@plusplusoneplusplus/coc-server';
import type { WSClient, ExplorerWatchHandler } from '@plusplusoneplusplus/coc-server';

function client(id: string): WSClient {
    return { socket: {} as any, id, send: vi.fn(), close: vi.fn(), lastSeen: Date.now() };
}

function sent(c: WSClient): any[] {
    return (c.send as any).mock.calls.map((call: [string]) => JSON.parse(call[0]));
}

function handler(live = true): ExplorerWatchHandler & { acquire: ReturnType<typeof vi.fn>; release: ReturnType<typeof vi.fn> } {
    return { acquire: vi.fn(async () => live), release: vi.fn(), dispose: vi.fn() } as any;
}

describe('WebSocket explorer watches', () => {
    let server: ProcessWebSocketServer;

    beforeEach(() => {
        server = new ProcessWebSocketServer();
    });

    function connect(c: WSClient) {
        (server as any).clients.add(c);
    }
    function message(c: WSClient, msg: unknown) {
        (server as any).handleClientMessage(c, msg);
    }

    it('acquires once per client and workspace, and answers with the live status', async () => {
        const h = handler(true);
        server.setExplorerWatcher(h);
        const a = client('a');
        connect(a);
        message(a, { type: 'watch-explorer', workspaceId: 'ws' });
        message(a, { type: 'watch-explorer', workspaceId: 'ws' });
        await vi.waitFor(() => expect(sent(a)).toEqual([{ type: 'explorer-watch-status', workspaceId: 'ws', live: true }]));
        expect(h.acquire).toHaveBeenCalledTimes(1);
    });

    it('answers live:false without a watcher so the dashboard polls', () => {
        const a = client('a');
        connect(a);
        message(a, { type: 'watch-explorer', workspaceId: 'ws' });
        expect(sent(a)).toEqual([{ type: 'explorer-watch-status', workspaceId: 'ws', live: false }]);
    });

    it('delivers explorer-changed only to clients watching that workspace', () => {
        server.setExplorerWatcher(handler());
        const a = client('a');
        const b = client('b');
        const plain = client('plain');
        [a, b, plain].forEach(connect);
        message(a, { type: 'watch-explorer', workspaceId: 'ws' });
        message(b, { type: 'watch-explorer', workspaceId: 'other' });
        (a.send as any).mockClear();
        (b.send as any).mockClear();
        server.sendExplorerChanged('ws', { dirs: ['src'], rescan: false });
        expect(sent(a)).toEqual([expect.objectContaining({ type: 'explorer-changed', workspaceId: 'ws', dirs: ['src'], rescan: false })]);
        expect(b.send).not.toHaveBeenCalled();
        expect(plain.send).not.toHaveBeenCalled();
    });

    it('keeps the general broadcast stream on a watching socket (one shared dashboard socket)', () => {
        server.setExplorerWatcher(handler());
        const a = client('a');
        connect(a);
        message(a, { type: 'watch-explorer', workspaceId: 'ws' });
        (a.send as any).mockClear();
        server.broadcastProcessEvent({ type: 'tasks-changed', workspaceId: 'ws', timestamp: 1 });
        server.broadcastGitChanged('other', 'commit');
        expect(sent(a).map(m => m.type)).toEqual(['tasks-changed', 'git-changed']);
    });

    it('sends a filtered socket its watched workspace git-changed once, and nothing for other workspaces', () => {
        server.setExplorerWatcher(handler());
        const a = client('a');
        connect(a);
        message(a, { type: 'subscribe', workspaceId: 'mine' });
        message(a, { type: 'watch-explorer', workspaceId: 'ws' });
        (a.send as any).mockClear();
        server.broadcastProcessEvent({ type: 'tasks-changed', workspaceId: 'ws', timestamp: 1 });
        server.broadcastGitChanged('ws', 'commit');
        server.broadcastGitChanged('other', 'commit');
        expect(sent(a)).toEqual([expect.objectContaining({ type: 'git-changed', workspaceId: 'ws' })]);
    });

    it('forwards git-changed for a watched workspace so decorations refresh', () => {
        server.setExplorerWatcher(handler());
        const a = client('a');
        connect(a);
        message(a, { type: 'watch-explorer', workspaceId: 'ws' });
        (a.send as any).mockClear();
        server.broadcastGitChanged('ws', 'commit');
        expect(sent(a)).toEqual([expect.objectContaining({ type: 'git-changed', workspaceId: 'ws' })]);
    });

    it('releases on unwatch and on disconnect, once per watch', () => {
        const h = handler();
        server.setExplorerWatcher(h);
        const a = client('a');
        connect(a);
        message(a, { type: 'watch-explorer', workspaceId: 'one' });
        message(a, { type: 'watch-explorer', workspaceId: 'two' });
        message(a, { type: 'unwatch-explorer', workspaceId: 'one' });
        message(a, { type: 'unwatch-explorer', workspaceId: 'one' });
        expect(h.release.mock.calls).toEqual([['one']]);
        (server as any).disconnectClient(a);
        (server as any).disconnectClient(a);
        expect(h.release.mock.calls).toEqual([['one'], ['two']]);
    });

    it('disposes the watcher when the server closes', () => {
        const h = handler();
        server.setExplorerWatcher(h);
        server.closeAll();
        expect(h.dispose).toHaveBeenCalledOnce();
    });
});
