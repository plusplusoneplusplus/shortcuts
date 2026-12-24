/**
 * Tests for TerminalWebSocketServer: connection handshake, PTY I/O
 * forwarding, resize, close, PTY exit, error handling, closeAll,
 * and heartbeat pruning.
 *
 * Uses a real HTTP server on port 0 with a mocked PTY module.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as http from 'http';
import type { AddressInfo } from 'net';
import { WebSocket } from 'ws';
import { TerminalWebSocketServer } from '../../../src/server/terminal/terminal-ws-server';
import { attachWebSocketUpgradeHandler } from '../../../src/server/streaming/websocket';
import { createMockProcessStore } from '../helpers/mock-process-store';
import type { MockProcessStore } from '../helpers/mock-process-store';
import { SCROLLBACK_MAX_BYTES, type IPty } from '@plusplusoneplusplus/coc-native';

// ============================================================================
// Mock PTY helpers
// ============================================================================

interface MockPty extends IPty {
    _emitData: (data: string) => void;
    _emitExit: (code: number, signal?: number) => void;
}

function createMockPty(overrides?: Partial<IPty>): MockPty {
    const dataListeners: Array<(data: string) => void> = [];
    const exitListeners: Array<(e: { exitCode: number; signal?: number }) => void> = [];
    return {
        pid: Math.floor(Math.random() * 10000) + 1000,
        cols: 80,
        rows: 24,
        write: vi.fn(),
        resize: vi.fn(),
        kill: vi.fn(),
        onData: vi.fn((cb: (data: string) => void) => {
            dataListeners.push(cb);
            return { dispose: () => { dataListeners.splice(dataListeners.indexOf(cb), 1); } };
        }),
        onExit: vi.fn((cb: (e: { exitCode: number; signal?: number }) => void) => {
            exitListeners.push(cb);
            return { dispose: () => { exitListeners.splice(exitListeners.indexOf(cb), 1); } };
        }),
        _emitData: (data: string) => dataListeners.forEach(cb => cb(data)),
        _emitExit: (code: number, signal?: number) =>
            exitListeners.forEach(cb => cb({ exitCode: code, signal })),
        ...overrides,
    };
}

// ============================================================================
// Helpers
// ============================================================================

const TEST_WORKSPACE = { id: 'test-ws', name: 'Test Workspace', rootPath: '/tmp/test-ws' };
let lastMockPty: MockPty;

function createTestServer(
    storeOverrides?: { workspaces?: typeof TEST_WORKSPACE[] },
): { server: http.Server; terminalWs: TerminalWebSocketServer; store: MockProcessStore } {
    const store = createMockProcessStore();
    const workspaces = storeOverrides?.workspaces ?? [TEST_WORKSPACE];
    (store.getWorkspaces as ReturnType<typeof vi.fn>).mockResolvedValue(workspaces);

    const mockSpawn = vi.fn(() => {
        lastMockPty = createMockPty();
        return lastMockPty;
    });

    const terminalWs = new TerminalWebSocketServer(store, {
        ptyModule: { spawn: mockSpawn },
    });
    const server = http.createServer();
    // Use the dispatch function so /ws/terminal routes correctly
    attachWebSocketUpgradeHandler(server, { handleUpgrade: () => {} } as any, terminalWs);
    return { server, terminalWs, store };
}

function startServer(server: http.Server): Promise<number> {
    return new Promise((resolve, reject) => {
        server.on('error', reject);
        server.listen(0, '127.0.0.1', () => {
            const addr = server.address() as AddressInfo;
            resolve(addr.port);
        });
    });
}

function connectTerminal(port: number, workspaceId = 'test-ws'): Promise<{ ws: WebSocket; messages: any[] }> {
    return new Promise((resolve, reject) => {
        const messages: any[] = [];
        const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/terminal?workspaceId=${workspaceId}`);
        ws.on('open', () => resolve({ ws, messages }));
        ws.on('message', (data: Buffer | string) => {
            const text = typeof data === 'string' ? data : data.toString('utf-8');
            messages.push(JSON.parse(text));
        });
        ws.on('error', reject);
    });
}

function sendMsg(ws: WebSocket, msg: any): void {
    ws.send(JSON.stringify(msg));
}

function waitForMessages(messages: any[], count: number, timeoutMs = 3000): Promise<void> {
    return new Promise((resolve, reject) => {
        const start = Date.now();
        const check = () => {
            if (messages.length >= count) resolve();
            else if (Date.now() - start > timeoutMs) reject(new Error(`Timed out waiting for ${count} messages, got ${messages.length}`));
            else setTimeout(check, 20);
        };
        check();
    });
}

function waitForCondition(predicate: () => boolean, timeoutMs = 3000): Promise<void> {
    return new Promise((resolve, reject) => {
        const start = Date.now();
        const check = () => {
            if (predicate()) resolve();
            else if (Date.now() - start > timeoutMs) reject(new Error('Timed out waiting for condition'));
            else setTimeout(check, 20);
        };
        check();
    });
}

function delay(ms: number): Promise<void> {
    return new Promise(resolve => setTimeout(resolve, ms));
}

// ============================================================================
// Tests
// ============================================================================

describe('TerminalWebSocketServer', () => {
    let server: http.Server;
    let terminalWs: TerminalWebSocketServer;
    let store: MockProcessStore;
    let port: number;
    let openSockets: WebSocket[] = [];

    beforeEach(async () => {
        ({ server, terminalWs, store } = createTestServer());
        port = await startServer(server);
        openSockets = [];
    });

    afterEach(async () => {
        for (const ws of openSockets) {
            try { ws.close(); } catch { /* ignore */ }
        }
        terminalWs.closeAll();
        await new Promise<void>((resolve, reject) => server.close(err => err ? reject(err) : resolve()));
    });

    // Helper: connect and track socket for cleanup
    async function connect(workspaceId = 'test-ws') {
        const expectedClientCount = workspaceId === TEST_WORKSPACE.id ? terminalWs.clientCount + 1 : terminalWs.clientCount;
        const result = await connectTerminal(port, workspaceId);
        openSockets.push(result.ws);
        if (workspaceId === TEST_WORKSPACE.id) {
            await waitForCondition(() => terminalWs.clientCount === expectedClientCount);
        }
        return result;
    }

    // Helper: connect and create a terminal session
    async function connectAndCreate(cols = 80, rows = 24) {
        const { ws, messages } = await connect();
        sendMsg(ws, { type: 'terminal-create', workspaceId: 'test-ws', cols, rows });
        await waitForMessages(messages, 1);
        expect(messages[0].type).toBe('terminal-created');
        const sessionId = messages[0].session.id;
        return { ws, messages, sessionId };
    }

    // ========================================================================
    // Connection handshake
    // ========================================================================

    it('answers invalid messages without closing the connection or calling native code', async () => {
        const { ws, messages } = await connect();
        const getSession = vi.spyOn(terminalWs.getSessionManager(), 'getSession');
        const destroySession = vi.spyOn(terminalWs.getSessionManager(), 'destroySession');
        const invalid = [
            null, [], 5, {}, { type: null },
            ...['terminal-attach', 'terminal-close', 'terminal-input', 'terminal-resize'].flatMap(type => [
                { type }, { type, sessionId: null }, { type, sessionId: {} },
            ]),
            { type: 'terminal-input', sessionId: 's', data: null },
            { type: 'terminal-resize', sessionId: 's', cols: 'x', rows: -1 },
        ];
        for (const [index, message] of invalid.entries()) {
            ws.send(JSON.stringify(message));
            await waitForMessages(messages, index + 1);
            expect(messages[index]).toEqual({
                type: 'terminal-error', sessionId: null, message: 'Invalid terminal message',
            });
            expect(ws.readyState).toBe(WebSocket.OPEN);
        }
        expect(getSession).not.toHaveBeenCalled();
        expect(destroySession).not.toHaveBeenCalled();
        sendMsg(ws, { type: 'terminal-create', workspaceId: 'test-ws' });
        await waitForMessages(messages, invalid.length + 1);
        expect(messages[invalid.length].type).toBe('terminal-created');
    });

    it('should reject connection with unknown workspaceId', async () => {
        const closePromise = new Promise<{ code: number; reason: string }>((resolve) => {
            const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/terminal?workspaceId=nonexistent`);
            openSockets.push(ws);
            ws.on('close', (code, reason) => resolve({ code, reason: reason.toString() }));
        });
        const { code } = await closePromise;
        expect(code).toBe(4001);
    });

    it('should reject connection with missing workspaceId', async () => {
        const closePromise = new Promise<{ code: number }>((resolve) => {
            const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/terminal`);
            openSockets.push(ws);
            ws.on('close', (code) => resolve({ code }));
        });
        const { code } = await closePromise;
        expect(code).toBe(4001);
    });

    // ========================================================================
    // Session creation
    // ========================================================================

    it('should create a terminal session and return terminal-created', async () => {
        const { ws, messages } = await connect();
        sendMsg(ws, { type: 'terminal-create', workspaceId: 'test-ws', cols: 100, rows: 30 });
        await waitForMessages(messages, 1, 10_000);

        expect(messages[0].type).toBe('terminal-created');
        expect(messages[0].session).toMatchObject({
            workspaceId: 'test-ws',
            cols: 100,
            rows: 30,
        });
        expect(typeof messages[0].session.id).toBe('string');
        expect(typeof messages[0].session.pid).toBe('number');
    });

    it('should return terminal-error when PTY spawn fails', async () => {
        // Create server with null ptyModule (unavailable)
        terminalWs.closeAll();
        await new Promise<void>((resolve, reject) => server.close(err => err ? reject(err) : resolve()));

        const storeForFail = createMockProcessStore();
        (storeForFail.getWorkspaces as ReturnType<typeof vi.fn>).mockResolvedValue([TEST_WORKSPACE]);
        const failTerminalWs = new TerminalWebSocketServer(storeForFail, {
            ptyModule: null, // native PTY not available
        });
        const failServer = http.createServer();
        attachWebSocketUpgradeHandler(failServer, { handleUpgrade: () => {} } as any, failTerminalWs);
        const failPort = await startServer(failServer);

        try {
            const failMessages: any[] = [];
            const ws = new WebSocket(`ws://127.0.0.1:${failPort}/ws/terminal?workspaceId=test-ws`);
            ws.on('message', (d: Buffer | string) => failMessages.push(JSON.parse(typeof d === 'string' ? d : d.toString())));
            await new Promise<void>((resolve, reject) => { ws.on('open', resolve); ws.on('error', reject); });

            sendMsg(ws, { type: 'terminal-create', workspaceId: 'test-ws' });
            await waitForMessages(failMessages, 1);

            expect(failMessages[0].type).toBe('terminal-error');
            expect(failMessages[0].message).toContain('not available');
            ws.close();
        } finally {
            failTerminalWs.closeAll();
            await new Promise<void>((resolve, reject) => failServer.close(err => err ? reject(err) : resolve()));
        }

        // Re-create the main server for afterEach
        ({ server, terminalWs, store } = createTestServer());
        port = await startServer(server);
    });

    // ========================================================================
    // PTY output → WebSocket
    // ========================================================================

    it('should forward PTY output to WebSocket as terminal-output messages', async () => {
        const { ws, messages, sessionId } = await connectAndCreate();

        // Trigger mock PTY output
        lastMockPty._emitData('hello world\r\n');
        await waitForMessages(messages, 2); // terminal-created + terminal-output

        const outputMsg = messages.find(m => m.type === 'terminal-output');
        expect(outputMsg).toBeDefined();
        expect(outputMsg.sessionId).toBe(sessionId);
        expect(outputMsg.data).toBe('hello world\r\n');
    });

    // ========================================================================
    // WebSocket input → PTY
    // ========================================================================

    it('should forward WebSocket input to PTY', async () => {
        const { ws, messages, sessionId } = await connectAndCreate();

        sendMsg(ws, { type: 'terminal-input', sessionId, data: 'ls\n' });
        await delay(50);

        expect(lastMockPty.write).toHaveBeenCalledWith('ls\n');
    });

    // ========================================================================
    // Resize
    // ========================================================================

    it('should handle terminal-resize messages', async () => {
        const { ws, messages, sessionId } = await connectAndCreate();

        sendMsg(ws, { type: 'terminal-resize', sessionId, cols: 120, rows: 40 });
        await delay(50);

        expect(lastMockPty.resize).toHaveBeenCalledWith(120, 40);
    });

    // ========================================================================
    // PTY exit
    // ========================================================================

    it('should send terminal-exit and close when PTY exits', async () => {
        const { ws, messages, sessionId } = await connectAndCreate();

        lastMockPty._emitExit(0);
        await waitForMessages(messages, 2); // terminal-created + terminal-exit

        const exitMsg = messages.find(m => m.type === 'terminal-exit');
        expect(exitMsg).toBeDefined();
        expect(exitMsg.sessionId).toBe(sessionId);
        expect(exitMsg.exitCode).toBe(0);
    });

    it('keeps the connection usable after input and resize race with shell exit', async () => {
        const { ws, messages, sessionId } = await connectAndCreate();
        lastMockPty._emitExit(0);
        await waitForMessages(messages, 2);
        const manager = terminalWs.getSessionManager();
        const write = vi.spyOn(manager, 'writeToSession').mockImplementation(() => { throw new Error('Session has exited'); });
        const resize = vi.spyOn(manager, 'resizeSession').mockImplementation(() => { throw new Error('Session has exited'); });

        sendMsg(ws, { type: 'terminal-input', sessionId, data: 'x' });
        sendMsg(ws, { type: 'terminal-resize', sessionId, cols: 120, rows: 40 });
        sendMsg(ws, { type: 'terminal-create', workspaceId: 'test-ws' });
        await waitForMessages(messages, 3);

        expect(write).toHaveBeenCalledWith(sessionId, 'x');
        expect(resize).toHaveBeenCalledWith(sessionId, 120, 40);
        expect(messages[2].type).toBe('terminal-created');
        expect(messages[2].session.id).not.toBe(sessionId);
        expect(ws.readyState).toBe(WebSocket.OPEN);
    });

    // ========================================================================
    // AC-02: WebSocket close detaches, never kills
    // ========================================================================

    it('AC-02: a dropped client can reattach to its still-running session', async () => {
        const { ws, sessionId } = await connectAndCreate();
        const pty = lastMockPty;

        ws.close();
        await waitForCondition(() => terminalWs.clientCount === 0);

        const { ws: ws2, messages: messages2 } = await connect();
        sendMsg(ws2, { type: 'terminal-attach', sessionId });
        await waitForMessages(messages2, 2);
        expect(messages2[0].type).toBe('terminal-created');
        expect(messages2[0].session.id).toBe(sessionId);

        pty._emitData('still-here');
        await waitForMessages(messages2, 3);
        expect(messages2[2]).toMatchObject({ type: 'terminal-output', sessionId, data: 'still-here' });
    });

    it('AC-02: one client disconnecting leaves a second attached client streaming', async () => {
        const { ws: ws1, sessionId } = await connectAndCreate();
        const pty = lastMockPty;

        const { ws: ws2, messages: messages2 } = await connect();
        sendMsg(ws2, { type: 'terminal-attach', sessionId });
        await waitForMessages(messages2, 2);

        ws1.close();
        await waitForCondition(() => terminalWs.clientCount === 1);

        expect(terminalWs.getSessionManager().getSession(sessionId)).toBeDefined();
        pty._emitData('after-peer-left');
        await waitForMessages(messages2, 3);
        expect(messages2[2]).toMatchObject({ type: 'terminal-output', sessionId, data: 'after-peer-left' });
    });

    it('AC-02: repeated detach/attach does not duplicate output for one session', async () => {
        const { ws, sessionId } = await connectAndCreate();
        const pty = lastMockPty;

        const { ws: ws2, messages: messages2 } = await connect();
        for (let i = 0; i < 3; i++) {
            sendMsg(ws2, { type: 'terminal-attach', sessionId });
            await waitForMessages(messages2, (i + 1) * 2);
        }

        pty._emitData('once');
        await delay(100);
        const outputs = messages2.filter(m => m.type === 'terminal-output');
        expect(outputs).toHaveLength(1);
        expect(outputs[0].data).toBe('once');
        ws.close();
    });

    // ========================================================================
    // terminal-close message
    // ========================================================================

    it('should destroy PTY session on terminal-close message', async () => {
        const { ws, messages, sessionId } = await connectAndCreate();

        const sessionManager = terminalWs.getSessionManager();
        expect(sessionManager.getSession(sessionId)).toBeDefined();

        sendMsg(ws, { type: 'terminal-close', sessionId });
        await delay(100);

        expect(sessionManager.getSession(sessionId)).toBeUndefined();
        // Client is still connected
        expect(terminalWs.clientCount).toBe(1);
    });

    // ========================================================================
    // closeAll
    // ========================================================================

    it('should clean up on server closeAll()', async () => {
        const { ws, messages, sessionId } = await connectAndCreate();
        const sessionManager = terminalWs.getSessionManager();

        const closePromise = new Promise<void>(resolve => ws.on('close', resolve));
        terminalWs.closeAll();
        await closePromise;

        expect(terminalWs.clientCount).toBe(0);
    });

    // ========================================================================
    // Multiple sessions per connection
    // ========================================================================

    it('should support multiple sessions per connection', async () => {
        const { ws, messages } = await connect();

        // Create two sessions
        sendMsg(ws, { type: 'terminal-create', workspaceId: 'test-ws', cols: 80, rows: 24 });
        await waitForMessages(messages, 1);
        const session1Id = messages[0].session.id;
        const pty1 = lastMockPty;

        sendMsg(ws, { type: 'terminal-create', workspaceId: 'test-ws', cols: 100, rows: 30 });
        await waitForMessages(messages, 2);
        const session2Id = messages[1].session.id;
        const pty2 = lastMockPty;

        expect(session1Id).not.toBe(session2Id);

        // Both PTYs forward output to the same WebSocket
        pty1._emitData('from-pty1');
        pty2._emitData('from-pty2');
        await waitForMessages(messages, 4); // 2 created + 2 output

        const outputs = messages.filter(m => m.type === 'terminal-output');
        expect(outputs).toHaveLength(2);
        expect(outputs.find(m => m.sessionId === session1Id)?.data).toBe('from-pty1');
        expect(outputs.find(m => m.sessionId === session2Id)?.data).toBe('from-pty2');
    });

    // ========================================================================
    // AC-03 — scrollback replay on attach
    // ========================================================================

    it('should replay buffered output when a client attaches', async () => {
        const { ws: creator, messages: created } = await connect();
        sendMsg(creator, { type: 'terminal-create', workspaceId: 'test-ws', cols: 80, rows: 24 });
        await waitForMessages(created, 1);
        const sessionId = created[0].session.id;
        const pty = lastMockPty;

        pty._emitData('line 1\r\n');
        pty._emitData('line 2\r\n');
        await waitForMessages(created, 3);

        const { ws: attacher, messages: attached } = await connect();
        sendMsg(attacher, { type: 'terminal-attach', sessionId });
        await waitForMessages(attached, 2);

        expect(attached[0].type).toBe('terminal-created');
        expect(attached[1]).toEqual({
            type: 'terminal-replay',
            sessionId,
            data: 'line 1\r\nline 2\r\n',
            truncated: false,
        });
    });

    it('should deliver the replay before any live output', async () => {
        const { ws: creator, messages: created } = await connect();
        sendMsg(creator, { type: 'terminal-create', workspaceId: 'test-ws', cols: 80, rows: 24 });
        await waitForMessages(created, 1);
        const sessionId = created[0].session.id;
        const pty = lastMockPty;

        pty._emitData('old output');
        await waitForMessages(created, 2);

        const { ws: attacher, messages: attached } = await connect();
        sendMsg(attacher, { type: 'terminal-attach', sessionId });
        await waitForMessages(attached, 2);

        pty._emitData('new output');
        await waitForMessages(attached, 3);

        const replayIndex = attached.findIndex(m => m.type === 'terminal-replay');
        const firstOutputIndex = attached.findIndex(m => m.type === 'terminal-output');
        expect(replayIndex).toBeGreaterThanOrEqual(0);
        expect(firstOutputIndex).toBeGreaterThan(replayIndex);
        expect(attached[firstOutputIndex].data).toBe('new output');
    });

    it('should send an empty replay when the session has produced no output', async () => {
        const { ws: creator, messages: created } = await connect();
        sendMsg(creator, { type: 'terminal-create', workspaceId: 'test-ws', cols: 80, rows: 24 });
        await waitForMessages(created, 1);
        const sessionId = created[0].session.id;

        const { ws: attacher, messages: attached } = await connect();
        sendMsg(attacher, { type: 'terminal-attach', sessionId });
        await waitForMessages(attached, 2);

        expect(attached[1]).toEqual({
            type: 'terminal-replay',
            sessionId,
            data: '',
            truncated: false,
        });
    });

    it('should flag the replay as truncated once output has been dropped', async () => {
        const { ws: creator, messages: created } = await connect();
        sendMsg(creator, { type: 'terminal-create', workspaceId: 'test-ws', cols: 80, rows: 24 });
        await waitForMessages(created, 1);
        const sessionId = created[0].session.id;

        // Overflow the buffer with one oversized chunk of PTY output.
        lastMockPty._emitData('z'.repeat(SCROLLBACK_MAX_BYTES + 1));
        expect(terminalWs.getSessionManager().getSession(sessionId)!.truncated).toBe(true);

        const { ws: attacher, messages: attached } = await connect();
        sendMsg(attacher, { type: 'terminal-attach', sessionId });
        await waitForMessages(attached, 2);

        expect(attached[1].type).toBe('terminal-replay');
        expect(attached[1].truncated).toBe(true);
    });

    it('should not send a replay when the attach fails', async () => {
        const { ws, messages } = await connect();
        sendMsg(ws, { type: 'terminal-attach', sessionId: 'does-not-exist' });
        await waitForMessages(messages, 1);
        await delay(100);

        expect(messages[0].type).toBe('terminal-error');
        expect(messages.some(m => m.type === 'terminal-replay')).toBe(false);
    });

    // ========================================================================
    // Client count
    // ========================================================================

    it('should track client count correctly', async () => {
        expect(terminalWs.clientCount).toBe(0);
        const { ws: ws1 } = await connect();
        expect(terminalWs.clientCount).toBe(1);
        const { ws: ws2 } = await connect();
        expect(terminalWs.clientCount).toBe(2);

        ws1.close();
        await delay(100);
        expect(terminalWs.clientCount).toBe(1);

        ws2.close();
        await delay(100);
        expect(terminalWs.clientCount).toBe(0);
    });
});
