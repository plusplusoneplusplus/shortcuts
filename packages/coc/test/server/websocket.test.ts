/**
 * Comprehensive tests for the ProcessWebSocketServer:
 * handshake, welcome message, process events (published to the change feed;
 * only process-updated rides /ws), heartbeat, shutdown,
 * and helper function unit tests.
 *
 * Uses port 0 (OS-assigned) for test isolation.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as http from 'http';
import { once } from 'node:events';
import type { AddressInfo } from 'net';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { WebSocket } from 'ws';
import { createExecutionServer } from '../../src/server/index';
import { ProcessWebSocketServer, toProcessSummary } from '@plusplusoneplusplus/coc-server';
import { SqliteProcessStore } from '@plusplusoneplusplus/forge';
import type { ExecutionServer } from '@plusplusoneplusplus/coc-server';
import type { ProcessSummary, ServerMessage } from '@plusplusoneplusplus/coc-server';
import type { AIProcess } from '@plusplusoneplusplus/forge';
import { resolveTaskRoot } from '../../src/server/tasks/task-root-resolver';

// ============================================================================
// Helpers
// ============================================================================

/** Create a WebSocket connection using the ws library client. */
function connectWebSocket(port: number, wsPath = '/ws'): Promise<{ ws: WebSocket; messages: string[] }> {
    return new Promise((resolve, reject) => {
        const messages: string[] = [];
        const ws = new WebSocket(`ws://localhost:${port}${wsPath}`);
        ws.on('open', () => resolve({ ws, messages }));
        ws.on('message', (data: Buffer | string) => {
            const text = typeof data === 'string' ? data : data.toString('utf-8');
            messages.push(text);
        });
        ws.on('error', reject);
    });
}

/** Send a JSON message via ws client. */
function sendMessage(ws: WebSocket, data: string): void {
    ws.send(data);
}

/** Wait for a specific number of messages or timeout. */
function waitForMessages(messages: string[], count: number, timeoutMs = 2000): Promise<void> {
    return new Promise((resolve, reject) => {
        const start = Date.now();
        const check = () => {
            if (messages.length >= count) {
                resolve();
            } else if (Date.now() - start > timeoutMs) {
                reject(new Error(`Timed out waiting for ${count} messages, got ${messages.length}: ${JSON.stringify(messages)}`));
            } else {
                setTimeout(check, 20);
            }
        };
        check();
    });
}

/** Every event the server publishes to its change feed (EventService.Watch), serialized. */
function published(srv: ExecutionServer): string[] {
    const events: string[] = [];
    srv.wsServer.onProcessEvent(message => events.push(JSON.stringify(message)));
    return events;
}

function delay(ms: number): Promise<void> {
    return new Promise(resolve => setTimeout(resolve, ms));
}

/** Create a minimal process body for the store. */
function makeAIProcess(overrides: Partial<AIProcess> = {}): AIProcess {
    return {
        id: `proc-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        promptPreview: 'Test prompt',
        fullPrompt: 'Full test prompt text',
        status: 'running',
        startTime: new Date(),
        type: 'clarification',
        ...overrides,
    } as AIProcess;
}

// ============================================================================
// Tests
// ============================================================================

describe('WebSocket Server', () => {
    let server: ExecutionServer | undefined;
    let dataDir: string;

    beforeEach(() => {
        dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ws-test-'));
    });

    afterEach(async () => {
        if (server) {
            await server.close();
            server = undefined;
        }
        fs.rmSync(dataDir, { recursive: true, force: true });
    });

    async function startServer(): Promise<ExecutionServer> {
        const store = new SqliteProcessStore({ dbPath: ':memory:' });
        server = await createExecutionServer({ port: 0, host: 'localhost', store, dataDir });
        return server;
    }

    // ========================================================================
    // Handshake
    // ========================================================================

    describe('Handshake', () => {
        it('should complete WebSocket handshake on /ws', async () => {
            const srv = await startServer();
            const { ws, messages } = await connectWebSocket(srv.port);
            expect(ws.readyState).toBe(WebSocket.OPEN);
            ws.close();
        });

        it('should reject upgrade to non-/ws path', async () => {
            const srv = await startServer();
            await expect(connectWebSocket(srv.port, '/other')).rejects.toThrow();
        });
    });

    // ========================================================================
    // Welcome Message
    // ========================================================================

    describe('Welcome Message', () => {
        it('should send welcome message on connect', async () => {
            const srv = await startServer();
            const { ws, messages } = await connectWebSocket(srv.port);

            await waitForMessages(messages, 1);

            const welcome = JSON.parse(messages[0]);
            expect(welcome.type).toBe('welcome');
            expect(welcome.clientId).toBeDefined();
            expect(typeof welcome.clientId).toBe('string');
            expect(typeof welcome.timestamp).toBe('number');

            ws.close();
        });

        it('should assign unique client IDs', async () => {
            const srv = await startServer();
            const conn1 = await connectWebSocket(srv.port);
            const conn2 = await connectWebSocket(srv.port);

            await waitForMessages(conn1.messages, 1);
            await waitForMessages(conn2.messages, 1);

            const id1 = JSON.parse(conn1.messages[0]).clientId;
            const id2 = JSON.parse(conn2.messages[0]).clientId;
            expect(id1).not.toBe(id2);

            conn1.ws.close();
            conn2.ws.close();
        });
    });

    // ========================================================================
    // Process Event Broadcasting
    // ========================================================================

    describe('Process Events', () => {
        it('should publish process-added', async () => {
            const srv = await startServer();
            const events = published(srv);

            const proc = makeAIProcess();
            await srv.store.addProcess(proc);

            await waitForMessages(events, 1);
            const event = JSON.parse(events[0]);
            expect(event.type).toBe('process-added');
            expect(event.process.id).toBe(proc.id);
            expect(event.process.status).toBe('running');
        });

        it('should send process-updated over /ws (the browser-control relay reads it)', async () => {
            const srv = await startServer();
            const proc = makeAIProcess();
            await srv.store.addProcess(proc);

            const { ws, messages } = await connectWebSocket(srv.port);
            await waitForMessages(messages, 1); // welcome

            await srv.store.updateProcess(proc.id, { status: 'completed' });

            await waitForMessages(messages, 2);

            const event = JSON.parse(messages[1]);
            expect(event.type).toBe('process-updated');
            expect(event.process.id).toBe(proc.id);
            expect(event.process.status).toBe('completed');

            ws.close();
        });

        it('should publish process-removed and processes-cleared without sending them over /ws', async () => {
            const srv = await startServer();
            const proc1 = makeAIProcess();
            const proc2 = makeAIProcess();
            await srv.store.addProcess(proc1);
            await srv.store.addProcess(proc2);
            const { ws, messages } = await connectWebSocket(srv.port);
            await waitForMessages(messages, 1); // welcome
            const events = published(srv);

            await srv.store.removeProcess(proc1.id);
            await srv.store.clearProcesses();

            await waitForMessages(events, 2);
            expect(events.map(event => JSON.parse(event).type)).toEqual(['process-removed', 'processes-cleared']);
            expect(JSON.parse(events[0]).processId).toBe(proc1.id);
            await delay(100);
            expect(messages).toHaveLength(1);

            ws.close();
        });

        it('should send process-updated to every client', async () => {
            const srv = await startServer();
            const proc = makeAIProcess();
            await srv.store.addProcess(proc);
            const conn1 = await connectWebSocket(srv.port);
            const conn2 = await connectWebSocket(srv.port);
            const conn3 = await connectWebSocket(srv.port);

            await waitForMessages(conn1.messages, 1);
            await waitForMessages(conn2.messages, 1);
            await waitForMessages(conn3.messages, 1);

            await srv.store.updateProcess(proc.id, { status: 'completed' });

            for (const conn of [conn1, conn2, conn3]) {
                await waitForMessages(conn.messages, 2);
                const event = JSON.parse(conn.messages[1]);
                expect(event.type).toBe('process-updated');
                expect(event.process.id).toBe(proc.id);
            }

            conn1.ws.close();
            conn2.ws.close();
            conn3.ws.close();
        });
    });

    // ========================================================================
    // Heartbeat and Timeout
    // ========================================================================

    describe('Heartbeat and Timeout', () => {
        it('should respond with pong on ping', async () => {
            const srv = await startServer();
            const { ws, messages } = await connectWebSocket(srv.port);
            await waitForMessages(messages, 1); // welcome

            sendMessage(ws, JSON.stringify({ type: 'ping' }));

            await waitForMessages(messages, 2);

            const pong = JSON.parse(messages[1]);
            expect(pong.type).toBe('pong');

            ws.close();
        });

        it('should remove connections after the client closes', async () => {
            const wsServer = new ProcessWebSocketServer();
            const httpServer = http.createServer();
            let ws: WebSocket | undefined;
            try {
                await new Promise<void>((resolve) => httpServer.listen(0, 'localhost', resolve));
                const addr = httpServer.address() as AddressInfo;
                wsServer.attach(httpServer);
                ({ ws } = await connectWebSocket(addr.port));
                expect(wsServer.clientCount).toBe(1);

                const closed = once(ws, 'close');
                ws.close();
                await closed;
                // The peer's close event can precede the server's close event.
                await vi.waitFor(() => expect(wsServer.clientCount).toBe(0));
            } finally {
                ws?.terminate();
                wsServer.closeAll();
                await new Promise<void>((resolve) => httpServer.close(() => resolve()));
            }
        });

        it('should prune a connection that does not answer heartbeat pings', async () => {
            // Control heartbeat ticks while leaving socket I/O and timeouts real.
            vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
            const wsServer = new ProcessWebSocketServer();
            const httpServer = http.createServer();
            let ws: WebSocket | undefined;
            try {
                await new Promise<void>((resolve) => httpServer.listen(0, 'localhost', resolve));
                const addr = httpServer.address() as AddressInfo;
                wsServer.attach(httpServer);
                ws = new WebSocket(`ws://localhost:${addr.port}/ws`, { autoPong: false });
                await once(ws, 'open');
                expect(wsServer.clientCount).toBe(1);

                const ping = once(ws, 'ping');
                vi.advanceTimersByTime(60_000);
                await ping;
                expect(wsServer.clientCount).toBe(1);

                const closed = once(ws, 'close');
                vi.advanceTimersByTime(60_000);
                expect(wsServer.clientCount).toBe(0);
                await closed;
            } finally {
                ws?.terminate();
                wsServer.closeAll();
                vi.useRealTimers();
                await new Promise<void>((resolve) => httpServer.close(() => resolve()));
            }
        });

        it('should keep active connections alive', async () => {
            const srv = await startServer();
            const { ws, messages } = await connectWebSocket(srv.port);
            await waitForMessages(messages, 1);

            // Send a ping to update lastSeen
            sendMessage(ws, JSON.stringify({ type: 'ping' }));
            await waitForMessages(messages, 2);

            // Client should still be connected
            expect(ws.readyState).toBe(WebSocket.OPEN);

            ws.close();
        });
    });

    // ========================================================================
    // Shutdown
    // ========================================================================

    describe('Shutdown', () => {
        it('should close all connections on closeAll', async () => {
            const wsServer = new ProcessWebSocketServer();
            const httpServer = http.createServer();

            await new Promise<void>((resolve) => httpServer.listen(0, 'localhost', resolve));
            const addr = httpServer.address() as AddressInfo;
            wsServer.attach(httpServer);

            const conn1 = await connectWebSocket(addr.port);
            const conn2 = await connectWebSocket(addr.port);
            expect(wsServer.clientCount).toBe(2);

            wsServer.closeAll();

            await delay(100);
            expect(wsServer.clientCount).toBe(0);

            httpServer.close();
        });

        it('should clear heartbeat interval on closeAll', async () => {
            const wsServer = new ProcessWebSocketServer();
            const httpServer = http.createServer();

            await new Promise<void>((resolve) => httpServer.listen(0, 'localhost', resolve));
            const addr = httpServer.address() as AddressInfo;
            wsServer.attach(httpServer);

            const { ws } = await connectWebSocket(addr.port);
            expect(wsServer.clientCount).toBe(1);

            wsServer.closeAll();

            // After closeAll, clientCount should be 0 and no errors thrown
            expect(wsServer.clientCount).toBe(0);

            // Calling closeAll again should be safe (no-op)
            wsServer.closeAll();
            expect(wsServer.clientCount).toBe(0);

            httpServer.close();
        });
    });

    // ========================================================================
    // Queue Event Broadcasting
    // ========================================================================

    describe('Queue Events', () => {
        it('should publish queue-updated when a task is enqueued', async () => {
            const srv = await startServer();
            const messages = published(srv);

            // Enqueue a task via ChatService.CreateChat
            const res = await new Promise<string>((resolve, reject) => {
                const reqBody = JSON.stringify({
                    type: 'chat',
                    priority: 'normal',
                    payload: { kind: 'chat', mode: 'autopilot', prompt: 'test' },
                    displayName: 'WS test task',
                });
                const req = http.request({
                    hostname: 'localhost',
                    port: srv.port,
                    path: '/rpc/coc.v1.ChatService/CreateChat',
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                }, (res) => {
                    let body = '';
                    res.on('data', (chunk: Buffer) => { body += chunk.toString(); });
                    res.on('end', () => resolve(body));
                });
                req.on('error', reject);
                req.write(JSON.stringify({ task: JSON.parse(reqBody) }));
                req.end();
            });

            // Wait for the queue-updated event
            await waitForMessages(messages, 1, 3000);

            const queueMsg = messages
                .map(m => { try { return JSON.parse(m); } catch { return null; } })
                .find(m => m && m.type === 'queue-updated');

            expect(queueMsg).toBeDefined();
            expect(queueMsg.queue).toBeDefined();
            expect(queueMsg.queue.stats).toBeDefined();
            expect(queueMsg.queue.queued).toBeDefined();
            expect(queueMsg.queue.running).toBeDefined();

        });

        it('queue-updated event should not include history field', async () => {
            const srv = await startServer();
            const messages = published(srv);

            const reqBody = JSON.stringify({
                type: 'chat',
                priority: 'normal',
                payload: { kind: 'chat', mode: 'plan', prompt: 'Review staged changes' },
                displayName: 'No-history test task',
            });
            await new Promise<void>((resolve, reject) => {
                const req = http.request({
                    hostname: 'localhost',
                    port: srv.port,
                    path: '/rpc/coc.v1.ChatService/CreateChat',
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                }, (res) => {
                    let body = '';
                    res.on('data', (chunk: Buffer) => { body += chunk.toString(); });
                    res.on('end', () => resolve());
                });
                req.on('error', reject);
                req.write(JSON.stringify({ task: JSON.parse(reqBody) }));
                req.end();
            });

            await delay(1000);

            const queueMsgs = messages
                .map(m => { try { return JSON.parse(m); } catch { return null; } })
                .filter(m => m && m.type === 'queue-updated');

            expect(queueMsgs.length).toBeGreaterThan(0);

            for (const msg of queueMsgs) {
                expect(msg.queue).not.toHaveProperty('history');
            }

        });
    });

    // ========================================================================
    // toProcessSummary
    // ========================================================================

    describe('toProcessSummary', () => {
        it('should convert AIProcess to ProcessSummary', () => {
            const now = new Date();
            const proc = makeAIProcess({
                id: 'test-id',
                promptPreview: 'Test',
                status: 'completed',
                type: 'clarification',
                startTime: now,
                endTime: now,
                error: 'some error',
                metadata: { workspaceId: 'ws-1' },
            });

            const summary = toProcessSummary(proc);
            expect(summary.id).toBe('test-id');
            expect(summary.promptPreview).toBe('Test');
            expect(summary.status).toBe('completed');
            expect(summary.type).toBe('clarification');
            expect(summary.startTime).toBe(now.toISOString());
            expect(summary.endTime).toBe(now.toISOString());
            expect(summary.error).toBe('some error');
            expect(summary.workspaceId).toBe('ws-1');
        });

        it('should omit endTime and error when not present', () => {
            const proc = makeAIProcess({
                endTime: undefined,
                error: undefined,
            });

            const summary = toProcessSummary(proc);
            expect(summary.endTime).toBeUndefined();
            expect(summary.error).toBeUndefined();
        });

        it('should strip large fields (fullPrompt, result)', () => {
            const proc = makeAIProcess({
                fullPrompt: 'x'.repeat(10000),
                result: 'y'.repeat(10000),
            });

            const summary = toProcessSummary(proc);
            expect(summary).not.toHaveProperty('fullPrompt');
            expect(summary).not.toHaveProperty('result');
        });
    });

    // ========================================================================
    // tasks-changed Message
    // ========================================================================

    describe('tasks-changed message', () => {
        it('should publish tasks-changed with its workspaceId', async () => {
            const srv = await startServer();
            const events = published(srv);

            // Create a temp workspace dir with a tasks folder for the TaskWatcher
            const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ws-tasks-bc-'));
            const tasksDir = resolveTaskRoot({ dataDir, rootPath: tmpRoot, workspaceId: 'ws-a' }).absolutePath;
            fs.mkdirSync(tasksDir, { recursive: true });

            // Register workspace — this triggers taskWatcher.watchWorkspace
            const { workspaceRequest } = await import('../helpers/workspace-rpc-request');
            await workspaceRequest(`http://localhost:${srv.port}/api/workspaces`, {
                method: 'POST',
                body: { id: 'ws-a', name: 'Workspace A', rootPath: tmpRoot },
            });

            // Give TaskWatcher time to attach
            await delay(100);

            // Create a task file to trigger the watcher
            fs.writeFileSync(path.join(tasksDir, 'new-task.md'), '# New task');

            // Wait for debounce (300ms)
            await delay(800);

            const taskEvents = events.map(m => JSON.parse(m)).filter(m => m?.type === 'tasks-changed');
            expect(taskEvents.length).toBeGreaterThanOrEqual(1);
            expect(taskEvents[0].workspaceId).toBe('ws-a');
            expect(taskEvents[0].timestamp).toBeTypeOf('number');

            fs.rmSync(tmpRoot, { recursive: true, force: true });
        });
    });

    // ========================================================================
    // Legacy wiki subscription messages
    // ========================================================================

    describe('legacy subscribe-wiki message', () => {
        it('is ignored and does not affect process event broadcasting', async () => {
            const srv = await startServer();
            const conn = await connectWebSocket(srv.port);
            await waitForMessages(conn.messages, 1);

            // An old client may still send this — it must be a no-op
            sendMessage(conn.ws, JSON.stringify({ type: 'subscribe-wiki', wikiId: 'w1' }));
            await delay(100);

            // Publish a process update (the one event /ws still carries)
            srv.wsServer.broadcastProcessEvent({
                type: 'process-updated',
                process: {
                    id: 'proc-1',
                    promptPreview: 'Test',
                    status: 'running',
                    startTime: new Date().toISOString(),
                },
            });
            await delay(200);

            const processEvents = conn.messages
                .map(m => { try { return JSON.parse(m); } catch { return null; } })
                .filter(m => m?.type === 'process-updated');
            expect(processEvents).toHaveLength(1);
            expect(processEvents[0].process.id).toBe('proc-1');

            conn.ws.close();
        });
    });

});
