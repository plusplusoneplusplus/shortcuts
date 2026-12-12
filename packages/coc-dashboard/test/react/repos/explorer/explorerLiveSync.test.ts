// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
    subscribeExplorerLive,
    type ExplorerLiveEvent,
} from '../../../../src/react/features/repo-detail/explorer/explorerLiveSync';
import { setRealtimeSocketFactoryForTests } from '../../../../src/react/api/realtimeSocket';
import { resetCloneRegistryForTests } from '../../../../src/react/repos/cloneRegistry';

class FakeSocket {
    readyState = 0;
    sent: string[] = [];
    closed = false;
    private listeners: Record<string, ((event: { data?: unknown }) => void)[]> = {};
    constructor(readonly url: string) {}
    addEventListener(type: string, listener: (event: { data?: unknown }) => void) {
        (this.listeners[type] ??= []).push(listener);
    }
    send(data: string) { this.sent.push(data); }
    close() { this.closed = true; }
    fire(type: string, data?: unknown) {
        if (type === 'open') this.readyState = 1;
        if (type === 'close') this.readyState = 3;
        for (const l of this.listeners[type] ?? []) l({ data: data === undefined ? undefined : JSON.stringify(data) });
    }
}

let sockets: FakeSocket[];
let restore: () => void;

beforeEach(() => {
    vi.useFakeTimers();
    resetCloneRegistryForTests();
    sockets = [];
    restore = setRealtimeSocketFactoryForTests(url => {
        const socket = new FakeSocket(url);
        sockets.push(socket);
        return socket;
    });
});

afterEach(() => {
    restore();
    vi.useRealTimers();
});

function events(): { list: ExplorerLiveEvent[]; listener: (e: ExplorerLiveEvent) => void } {
    const list: ExplorerLiveEvent[] = [];
    return { list, listener: e => list.push(e) };
}

describe('subscribeExplorerLive', () => {
    it('opens one shared socket per workspace and asks the server to watch it', () => {
        const a = events();
        const b = events();
        const offA = subscribeExplorerLive('ws', undefined, a.listener);
        const offB = subscribeExplorerLive('ws', undefined, b.listener);
        expect(sockets).toHaveLength(1);
        expect(sockets[0].url).toMatch(/^ws:\/\/.*\/ws$/);
        sockets[0].fire('open');
        expect(sockets[0].sent.map(s => JSON.parse(s))).toEqual([{ type: 'watch-explorer', workspaceId: 'ws' }]);
        offA();
        expect(sockets[0].closed).toBe(false);
        offB();
        expect(sockets[0].closed).toBe(true);
    });

    it('reports status and changes for its own workspace only', () => {
        const a = events();
        const off = subscribeExplorerLive('ws', undefined, a.listener);
        const socket = sockets[0];
        socket.fire('message', { type: 'explorer-watch-status', workspaceId: 'ws', live: true });
        socket.fire('message', { type: 'explorer-changed', workspaceId: 'ws', dirs: ['src', 7], rescan: false });
        socket.fire('message', { type: 'explorer-changed', workspaceId: 'other', dirs: ['x'], rescan: false });
        socket.fire('message', { type: 'git-changed', workspaceId: 'ws', trigger: 'commit' });
        expect(a.list).toEqual([
            { kind: 'status', live: true },
            { kind: 'changed', dirs: ['src'], rescan: false },
            { kind: 'git' },
        ]);
        off();
    });

    it('tells a late subscriber the channel is already live', () => {
        const first = events();
        const off1 = subscribeExplorerLive('ws', undefined, first.listener);
        sockets[0].fire('message', { type: 'explorer-watch-status', workspaceId: 'ws', live: true });
        const late = events();
        const off2 = subscribeExplorerLive('ws', undefined, late.listener);
        expect(late.list).toEqual([{ kind: 'status', live: true }]);
        off1();
        off2();
    });

    it('goes not-live on close, reconnects with backoff, and rescans after coming back', () => {
        const a = events();
        const off = subscribeExplorerLive('ws', undefined, a.listener);
        sockets[0].fire('message', { type: 'explorer-watch-status', workspaceId: 'ws', live: true });
        sockets[0].fire('close');
        expect(a.list.at(-1)).toEqual({ kind: 'status', live: false });
        vi.advanceTimersByTime(999);
        expect(sockets).toHaveLength(1);
        vi.advanceTimersByTime(1);
        expect(sockets).toHaveLength(2);
        sockets[1].fire('message', { type: 'explorer-watch-status', workspaceId: 'ws', live: true });
        expect(a.list.slice(-2)).toEqual([
            { kind: 'status', live: true },
            { kind: 'changed', dirs: [], rescan: true },
        ]);
        off();
    });

    it('stops reconnecting once nobody listens', () => {
        const a = events();
        const off = subscribeExplorerLive('ws', undefined, a.listener);
        sockets[0].fire('close');
        off();
        vi.advanceTimersByTime(60_000);
        expect(sockets).toHaveLength(1);
    });

    it('never connects for an unresolved remote owner', () => {
        const a = events();
        const off = subscribeExplorerLive('ws', 'remote:server-1:ws', a.listener);
        expect(sockets).toHaveLength(0);
        expect(a.list).toEqual([]);
        off();
    });
});
