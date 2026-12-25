/**
 * Tests for useTerminalWebSocket — connection, reconnect, sendInput, sendResize, cleanup.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import { useTerminalWebSocket } from '../../../src/react/features/terminal/hooks/useTerminalWebSocket';
import {
    registerCloneBaseUrls,
    resetCloneRegistryForTests,
} from '../../../src/react/repos/cloneRegistry';

// ── Minimal WebSocket mock ────────────────────────────────────────────

class MockWebSocket {
    static instances: MockWebSocket[] = [];
    static OPEN = 1;
    url: string;
    onopen: (() => void) | null = null;
    onerror: ((e: Event) => void) | null = null;
    onclose: (() => void) | null = null;
    onmessage: ((e: MessageEvent) => void) | null = null;
    readyState = 0; // CONNECTING
    close = vi.fn(() => {
        this.readyState = 3; // CLOSED
        this.onclose?.();
    });
    send = vi.fn();

    constructor(url: string) {
        this.url = url;
        MockWebSocket.instances.push(this);
    }

    _open() {
        this.readyState = 1;
        this.onopen?.();
    }

    _message(data: any) {
        this.onmessage?.({ data: JSON.stringify(data) } as MessageEvent);
    }

    static reset() {
        MockWebSocket.instances = [];
    }

    static get last(): MockWebSocket {
        return MockWebSocket.instances[MockWebSocket.instances.length - 1];
    }
}

vi.mock('../../../src/react/utils/config', () => ({
    getApiBase: () => '/api',
    isRalphEnabled: () => false,
    getWsPath: () => '/ws',
    getWsUrl: () => 'ws://localhost/ws',
}));

// Stub window.location
Object.defineProperty(globalThis, 'location', {
    value: { protocol: 'http:', host: 'localhost' },
    writable: true,
    configurable: true,
});

describe('useTerminalWebSocket', () => {
    beforeEach(() => {
        MockWebSocket.reset();
        vi.stubGlobal('WebSocket', MockWebSocket);
        vi.useFakeTimers();
        resetCloneRegistryForTests();
    });

    afterEach(() => {
        vi.unstubAllGlobals();
        vi.useRealTimers();
        vi.restoreAllMocks();
        resetCloneRegistryForTests();
    });

    it('connect() opens WebSocket to correct URL', () => {
        const { result } = renderHook(() =>
            useTerminalWebSocket({ onMessage: vi.fn() }),
        );
        act(() => { result.current.connect('ws-123', 80, 24); });
        expect(MockWebSocket.last.url).toBe(
            'ws://localhost/ws/terminal?workspaceId=ws-123&cols=80&rows=24'
        );
    });

    it('AC-07: opens a remote clone PTY against the remote server', () => {
        registerCloneBaseUrls([{ workspaceId: 'remote-ws', baseUrl: 'http://127.0.0.1:4000' }]);
        const { result } = renderHook(() =>
            useTerminalWebSocket({ onMessage: vi.fn() }),
        );
        act(() => { result.current.connect('remote-ws', 80, 24); });
        expect(MockWebSocket.last.url).toBe(
            'ws://127.0.0.1:4000/ws/terminal?workspaceId=remote-ws&cols=80&rows=24'
        );
    });

    it('routes explicit same-id clone owners while sending the raw workspace id', () => {
        registerCloneBaseUrls([
            { workspaceId: 'shared', serverId: 'a', baseUrl: 'https://a.example' },
            { workspaceId: 'shared', serverId: 'b', baseUrl: 'https://b.example' },
        ]);
        const { result } = renderHook(() => useTerminalWebSocket({
            onMessage: vi.fn(), routingRef: 'remote:b:shared',
        }));
        act(() => { result.current.connect('shared', 80, 24); MockWebSocket.last._open(); });
        expect(MockWebSocket.last.url).toBe('wss://b.example/ws/terminal?workspaceId=shared&cols=80&rows=24');
        expect(MockWebSocket.last.send).toHaveBeenCalledWith(JSON.stringify({
            type: 'terminal-create', workspaceId: 'shared', cols: 80, rows: 24,
        }));
    });

    it('pins an explicit local terminal owner to page origin', () => {
        registerCloneBaseUrls([{ workspaceId: 'shared', baseUrl: 'https://remote.example' }]);
        const { result } = renderHook(() => useTerminalWebSocket({ onMessage: vi.fn(), routingRef: null }));
        act(() => { result.current.connect('shared', 80, 24); });
        expect(MockWebSocket.last.url).toBe('ws://localhost/ws/terminal?workspaceId=shared&cols=80&rows=24');
    });

    it('AC-07: opens a LOCAL clone PTY against the page origin (unchanged)', () => {
        registerCloneBaseUrls([{ workspaceId: 'remote-ws', baseUrl: 'http://127.0.0.1:4000' }]);
        const { result } = renderHook(() =>
            useTerminalWebSocket({ onMessage: vi.fn() }),
        );
        // 'local-ws' is not registered → page-origin URL.
        act(() => { result.current.connect('local-ws', 80, 24); });
        expect(MockWebSocket.last.url).toBe(
            'ws://localhost/ws/terminal?workspaceId=local-ws&cols=80&rows=24'
        );
    });

    it('status transitions: closed → connecting → open', () => {
        const { result } = renderHook(() =>
            useTerminalWebSocket({ onMessage: vi.fn() }),
        );
        expect(result.current.status).toBe('closed');
        expect(result.current.hasConnected).toBe(false);

        act(() => { result.current.connect('ws-123', 80, 24); });
        expect(result.current.status).toBe('connecting');

        act(() => { MockWebSocket.last._open(); });
        expect(result.current.status).toBe('open');
        expect(result.current.hasConnected).toBe(true);

        act(() => { MockWebSocket.last.onclose?.(); });
        expect(result.current.status).toBe('closed');
        expect(result.current.hasConnected).toBe(true);
    });

    it('shows an initial failure while retrying and clears it after a later connection succeeds', () => {
        const { result } = renderHook(() => useTerminalWebSocket({ onMessage: vi.fn() }));
        act(() => { result.current.connect('ws-123', 80, 24); });
        expect(result.current.status).toBe('connecting');
        expect(result.current.initialConnectionFailed).toBe(false);

        act(() => { MockWebSocket.last.onclose?.(); });
        expect(result.current.initialConnectionFailed).toBe(true);

        act(() => { vi.advanceTimersByTime(1100); });
        expect(result.current.status).toBe('connecting');
        expect(result.current.initialConnectionFailed).toBe(true);
        act(() => { MockWebSocket.last._open(); });
        expect(result.current.initialConnectionFailed).toBe(false);
        expect(result.current.hasConnected).toBe(true);
    });

    it('sends terminal-create message on open', () => {
        const { result } = renderHook(() =>
            useTerminalWebSocket({ onMessage: vi.fn() }),
        );
        act(() => { result.current.connect('ws-123', 80, 24); });
        act(() => { MockWebSocket.last._open(); });

        // First send call should be terminal-create
        expect(MockWebSocket.last.send).toHaveBeenCalledWith(
            JSON.stringify({ type: 'terminal-create', workspaceId: 'ws-123', cols: 80, rows: 24 })
        );
    });

    it('sends terminal-attach message in attach mode and stores attached sessionId', () => {
        const { result } = renderHook(() =>
            useTerminalWebSocket({ onMessage: vi.fn() }),
        );
        act(() => {
            result.current.connect('ws-123', 80, 24, { mode: 'attach', sessionId: 'sess-existing' });
        });
        act(() => { MockWebSocket.last._open(); });

        expect(MockWebSocket.last.send).toHaveBeenCalledWith(
            JSON.stringify({ type: 'terminal-attach', sessionId: 'sess-existing' })
        );

        act(() => {
            MockWebSocket.last._message({
                type: 'terminal-created',
                session: { id: 'sess-existing', workspaceId: 'ws-123', cols: 80, rows: 24, createdAt: 0, lastActivity: 0, pid: 1234 },
            });
        });
        act(() => { result.current.sendInput('attached input'); });

        expect(MockWebSocket.last.send).toHaveBeenCalledWith(
            JSON.stringify({ type: 'terminal-input', sessionId: 'sess-existing', data: 'attached input' })
        );
    });

    it('stores sessionId from terminal-created response', () => {
        const onMessage = vi.fn();
        const { result } = renderHook(() =>
            useTerminalWebSocket({ onMessage }),
        );
        act(() => { result.current.connect('ws-123', 80, 24); });
        act(() => { MockWebSocket.last._open(); });

        // Simulate server terminal-created response
        act(() => {
            MockWebSocket.last._message({
                type: 'terminal-created',
                session: { id: 'sess-abc', workspaceId: 'ws-123', cols: 80, rows: 24, createdAt: 0, lastActivity: 0, pid: 1234 },
            });
        });

        // onMessage should still receive the message
        expect(onMessage).toHaveBeenCalledWith(expect.objectContaining({ type: 'terminal-created' }));

        // Now sendInput should include sessionId
        act(() => { result.current.sendInput('hello'); });
        expect(MockWebSocket.last.send).toHaveBeenCalledWith(
            JSON.stringify({ type: 'terminal-input', sessionId: 'sess-abc', data: 'hello' })
        );
    });

    it('sendInput sends JSON message with sessionId when connected', () => {
        const { result } = renderHook(() =>
            useTerminalWebSocket({ onMessage: vi.fn() }),
        );
        act(() => { result.current.connect('ws-123', 80, 24); });
        act(() => { MockWebSocket.last._open(); });
        act(() => {
            MockWebSocket.last._message({
                type: 'terminal-created',
                session: { id: 'sess-abc', workspaceId: 'ws-123', cols: 80, rows: 24, createdAt: 0, lastActivity: 0, pid: 1234 },
            });
        });

        act(() => { result.current.sendInput('hello'); });
        expect(MockWebSocket.last.send).toHaveBeenCalledWith(
            JSON.stringify({ type: 'terminal-input', sessionId: 'sess-abc', data: 'hello' })
        );
    });

    it('sendInput is no-op when no session exists', () => {
        const { result } = renderHook(() =>
            useTerminalWebSocket({ onMessage: vi.fn() }),
        );
        // No connect, no session
        act(() => { result.current.sendInput('hello'); });
        expect(MockWebSocket.instances).toHaveLength(0);
    });

    it('sendInput is no-op before terminal-created', () => {
        const { result } = renderHook(() =>
            useTerminalWebSocket({ onMessage: vi.fn() }),
        );
        act(() => { result.current.connect('ws-123', 80, 24); });
        act(() => { MockWebSocket.last._open(); });
        MockWebSocket.last.send.mockClear();

        // sendInput before terminal-created should be no-op (no sessionId)
        act(() => { result.current.sendInput('hello'); });
        expect(MockWebSocket.last.send).not.toHaveBeenCalled();
    });

    it('sendResize sends JSON message with sessionId', () => {
        const { result } = renderHook(() =>
            useTerminalWebSocket({ onMessage: vi.fn() }),
        );
        act(() => { result.current.connect('ws-123', 80, 24); });
        act(() => { MockWebSocket.last._open(); });
        act(() => {
            MockWebSocket.last._message({
                type: 'terminal-created',
                session: { id: 'sess-abc', workspaceId: 'ws-123', cols: 80, rows: 24, createdAt: 0, lastActivity: 0, pid: 1234 },
            });
        });

        act(() => { result.current.sendResize(120, 40); });
        expect(MockWebSocket.last.send).toHaveBeenCalledWith(
            JSON.stringify({ type: 'terminal-resize', sessionId: 'sess-abc', cols: 120, rows: 40 })
        );
    });

    // ── AC-02: detach vs kill ─────────────────────────────────────────

    function connectAndCreate() {
        const rendered = renderHook(() =>
            useTerminalWebSocket({ onMessage: vi.fn() }),
        );
        act(() => { rendered.result.current.connect('ws-123', 80, 24); });
        act(() => { MockWebSocket.last._open(); });
        act(() => {
            MockWebSocket.last._message({
                type: 'terminal-created',
                session: { id: 'sess-abc', workspaceId: 'ws-123', cols: 80, rows: 24, createdAt: 0, lastActivity: 0, pid: 1234 },
            });
        });
        return rendered;
    }

    it('AC-02: disconnect() closes the WebSocket without sending terminal-close', () => {
        const { result } = connectAndCreate();

        act(() => { result.current.disconnect(); });

        const sent = MockWebSocket.last.send.mock.calls.map(([raw]: [string]) => JSON.parse(raw).type);
        expect(sent).not.toContain('terminal-close');
        expect(MockWebSocket.last.close).toHaveBeenCalled();
        expect(result.current.status).toBe('closed');

        // Manual close — no reconnect.
        act(() => { vi.advanceTimersByTime(5000); });
        expect(MockWebSocket.instances).toHaveLength(1);
    });

    it('AC-02: killSession() sends terminal-close then closes WebSocket', () => {
        const { result } = connectAndCreate();

        act(() => { result.current.killSession(); });
        expect(MockWebSocket.last.send).toHaveBeenCalledWith(
            JSON.stringify({ type: 'terminal-close', sessionId: 'sess-abc' })
        );
        expect(result.current.status).toBe('closed');

        act(() => { vi.advanceTimersByTime(5000); });
        expect(MockWebSocket.instances).toHaveLength(1);
    });

    it('AC-02: unmount detaches without sending terminal-close', () => {
        const { unmount } = connectAndCreate();
        const socket = MockWebSocket.last;

        act(() => { unmount(); });

        const sent = socket.send.mock.calls.map(([raw]: [string]) => JSON.parse(raw).type);
        expect(sent).not.toContain('terminal-close');
        expect(socket.close).toHaveBeenCalled();
    });

    it('reconnects with exponential backoff on unexpected close', () => {
        const { result } = renderHook(() =>
            useTerminalWebSocket({ onMessage: vi.fn() }),
        );
        act(() => { result.current.connect('ws-123', 80, 24); });
        act(() => { MockWebSocket.last._open(); });

        // First close — reconnect after 1000ms
        act(() => {
            MockWebSocket.last.readyState = 3;
            MockWebSocket.last.onclose?.();
        });
        act(() => { vi.advanceTimersByTime(1000); });
        expect(MockWebSocket.instances).toHaveLength(2);

        // Second close without open — reconnect after 2000ms (doubled)
        act(() => { MockWebSocket.last.onclose?.(); });
        act(() => { vi.advanceTimersByTime(1000); });
        expect(MockWebSocket.instances).toHaveLength(2); // not yet

        act(() => { vi.advanceTimersByTime(1000); });
        expect(MockWebSocket.instances).toHaveLength(3);
    });

    // ── AC-07: create-mode reconnect reattaches ───────────────────────

    it('AC-07: reconnect after a create reattaches to the same session', () => {
        connectAndCreate();

        // Unexpected drop → reconnect.
        act(() => { MockWebSocket.last.onclose?.(); });
        act(() => { vi.advanceTimersByTime(1000); });
        expect(MockWebSocket.instances).toHaveLength(2);

        act(() => { MockWebSocket.last._open(); });
        const sent = MockWebSocket.last.send.mock.calls.map(([raw]: [string]) => JSON.parse(raw));
        expect(sent[0]).toEqual({ type: 'terminal-attach', sessionId: 'sess-abc' });
        expect(sent.map((m) => m.type)).not.toContain('terminal-create');
    });

    it('AC-07: the adopted sessionId survives the reconnect for input', () => {
        const { result } = connectAndCreate();

        act(() => { MockWebSocket.last.onclose?.(); });
        act(() => { vi.advanceTimersByTime(1000); });
        act(() => { MockWebSocket.last._open(); });

        // No terminal-created replay needed — the id was kept across sockets.
        act(() => { result.current.sendInput('after reconnect'); });
        expect(MockWebSocket.last.send).toHaveBeenCalledWith(
            JSON.stringify({ type: 'terminal-input', sessionId: 'sess-abc', data: 'after reconnect' })
        );
    });

    it('AC-07: reattach failure falls back to create with a notice', () => {
        const onMessage = vi.fn();
        const rendered = renderHook(() => useTerminalWebSocket({ onMessage }));
        act(() => { rendered.result.current.connect('ws-123', 80, 24); });
        act(() => { MockWebSocket.last._open(); });
        act(() => {
            MockWebSocket.last._message({
                type: 'terminal-created',
                session: { id: 'sess-abc', workspaceId: 'ws-123', cols: 80, rows: 24, createdAt: 0, lastActivity: 0, pid: 1234 },
            });
        });

        act(() => { MockWebSocket.last.onclose?.(); });
        act(() => { vi.advanceTimersByTime(1000); });
        act(() => { MockWebSocket.last._open(); });
        MockWebSocket.last.send.mockClear();
        onMessage.mockClear();

        // Server no longer has the PTY.
        act(() => {
            MockWebSocket.last._message({
                type: 'terminal-error',
                sessionId: 'sess-abc',
                message: 'Terminal session not found',
            });
        });

        // The bare error is swallowed in favour of a readable notice…
        expect(onMessage).toHaveBeenCalledTimes(1);
        expect(onMessage.mock.calls[0][0]).toEqual({
            type: 'terminal-notice',
            sessionId: null,
            message: 'Previous terminal session is gone — started a new shell.',
        });
        // …and a fresh shell is requested on the same socket.
        expect(MockWebSocket.last.send).toHaveBeenCalledWith(
            JSON.stringify({ type: 'terminal-create', workspaceId: 'ws-123', cols: 80, rows: 24 })
        );
    });

    it('AC-07: an explicitly attached tab surfaces the error instead of creating', () => {
        const onMessage = vi.fn();
        const rendered = renderHook(() => useTerminalWebSocket({ onMessage }));
        act(() => {
            rendered.result.current.connect('ws-123', 80, 24, { mode: 'attach', sessionId: 'sess-gone' });
        });
        act(() => { MockWebSocket.last._open(); });
        MockWebSocket.last.send.mockClear();

        act(() => {
            MockWebSocket.last._message({
                type: 'terminal-error',
                sessionId: 'sess-gone',
                message: 'Terminal session not found',
            });
        });

        expect(onMessage).toHaveBeenCalledWith(expect.objectContaining({ type: 'terminal-error' }));
        const sent = MockWebSocket.last.send.mock.calls.map(([raw]: [string]) => JSON.parse(raw).type);
        expect(sent).not.toContain('terminal-create');
    });

    it('onMessage callback receives parsed server messages', () => {
        const onMessage = vi.fn();
        const { result } = renderHook(() =>
            useTerminalWebSocket({ onMessage }),
        );
        act(() => { result.current.connect('ws-123', 80, 24); });
        act(() => { MockWebSocket.last._open(); });

        act(() => { MockWebSocket.last._message({ type: 'terminal-output', data: 'hello' }); });
        expect(onMessage).toHaveBeenCalledWith({ type: 'terminal-output', data: 'hello' });
    });

    it('cleanup on unmount closes WebSocket', () => {
        const { result, unmount } = renderHook(() =>
            useTerminalWebSocket({ onMessage: vi.fn() }),
        );
        act(() => { result.current.connect('ws-123', 80, 24); });
        act(() => { MockWebSocket.last._open(); });

        unmount();
        expect(MockWebSocket.last.close).toHaveBeenCalled();
    });

    it('sends ping every 30s when connected', () => {
        const { result } = renderHook(() =>
            useTerminalWebSocket({ onMessage: vi.fn() }),
        );
        act(() => { result.current.connect('ws-123', 80, 24); });
        act(() => { MockWebSocket.last._open(); });

        act(() => { vi.advanceTimersByTime(30000); });
        expect(MockWebSocket.last.send).toHaveBeenCalledWith(
            JSON.stringify({ type: 'ping' })
        );
    });
});
