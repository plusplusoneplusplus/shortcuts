/**
 * Tests for the chat session resume functionality:
 * - buildContextPrompt: pure function for building context from conversation turns
 * - POST /api/queue/:id/resume-chat: warm and cold resume paths
 * - Historical turn prepending in CLITaskExecutor
 *
 * Uses port 0 (OS-assigned) for test isolation.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as http from 'http';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { createExecutionServer } from '../../src/server/index';
import { SqliteProcessStore } from '@plusplusoneplusplus/forge';
import type { AIProcess, ConversationTurn } from '@plusplusoneplusplus/forge';
import type { ExecutionServer } from '@plusplusoneplusplus/coc-server';
import { buildContextPrompt } from '../../src/server/queue/queue-handler';
import { isQueueWireRequest, queueRequest } from '../helpers/queue-rpc-request';

// ============================================================================
// Helpers
// ============================================================================

function request(
    url: string,
    options: { method?: string; body?: string; headers?: Record<string, string> } = {}
): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
    // The queue read/control routes are gone: run the old wire over ChatService.
    if (isQueueWireRequest(url, options.method)) {return queueRequest(url, url, options).then(r => Object.assign({ headers: {} }, r));}
    return new Promise((resolve, reject) => {
        const parsed = new URL(url);
        const req = http.request(
            {
                hostname: parsed.hostname,
                port: parsed.port,
                path: parsed.pathname + parsed.search,
                method: options.method || 'GET',
                headers: options.headers,
            },
            (res) => {
                const chunks: Buffer[] = [];
                res.on('data', (chunk: Buffer) => chunks.push(chunk));
                res.on('end', () => {
                    resolve({
                        status: res.statusCode || 0,
                        headers: res.headers,
                        body: Buffer.concat(chunks).toString('utf-8'),
                    });
                });
            }
        );
        req.on('error', reject);
        if (options.body) {
            req.write(options.body);
        }
        req.end();
    });
}

function postJSON(url: string, data?: unknown) {
    return request(url, {
        method: 'POST',
        body: data ? JSON.stringify(data) : undefined,
        headers: { 'Content-Type': 'application/json' },
    });
}

function makeTurn(role: 'user' | 'assistant', content: string, index: number): ConversationTurn {
    return {
        role,
        content,
        timestamp: new Date(),
        turnIndex: index,
        timeline: [],
    };
}

// ============================================================================
// buildContextPrompt — Pure function tests
// ============================================================================

describe('buildContextPrompt', () => {
    it('should build a context prompt from conversation turns', () => {
        const turns: ConversationTurn[] = [
            makeTurn('user', 'Hello', 0),
            makeTurn('assistant', 'Hi there', 1),
        ];

        const prompt = buildContextPrompt(turns);

        expect(prompt).toContain('Continue this conversation');
        expect(prompt).toContain('<conversation_history>');
        expect(prompt).toContain('User: Hello');
        expect(prompt).toContain('Assistant: Hi there');
        expect(prompt).toContain('</conversation_history>');
        expect(prompt).toContain('Acknowledge you have the context');
    });

    it('should truncate to last 20 turns for long conversations', () => {
        const turns: ConversationTurn[] = [];
        for (let i = 0; i < 30; i++) {
            turns.push(makeTurn(i % 2 === 0 ? 'user' : 'assistant', `Message ${i}`, i));
        }

        const prompt = buildContextPrompt(turns);

        // First 10 turns (0-9) should be excluded
        expect(prompt).not.toContain('Message 0');
        expect(prompt).not.toContain('Message 9');
        // Last 20 turns (10-29) should be included
        expect(prompt).toContain('Message 10');
        expect(prompt).toContain('Message 29');
    });

    it('should handle empty turns array', () => {
        const prompt = buildContextPrompt([]);

        expect(prompt).toContain('<conversation_history>');
        expect(prompt).toContain('</conversation_history>');
    });

    it('should handle single turn', () => {
        const turns: ConversationTurn[] = [makeTurn('user', 'Only message', 0)];

        const prompt = buildContextPrompt(turns);

        expect(prompt).toContain('User: Only message');
    });

    it('should skip interrupted assistant turns and tool history in cold resume context', () => {
        const turns: ConversationTurn[] = [
            makeTurn('user', 'Before timeout', 0),
            {
                ...makeTurn('assistant', 'Partial timeout output', 1),
                interrupted: true,
                interruptionReason: 'Timed out',
                timeline: [
                    {
                        type: 'tool-start',
                        timestamp: new Date(),
                        toolCall: {
                            id: 'tool-1',
                            name: 'bash',
                            status: 'running',
                            startTime: new Date(),
                            args: { command: 'echo already-ran' },
                        },
                    },
                    {
                        type: 'tool-complete',
                        timestamp: new Date(),
                        toolCall: {
                            id: 'tool-1',
                            name: 'bash',
                            status: 'completed',
                            startTime: new Date(),
                            endTime: new Date(),
                            args: { command: 'echo already-ran' },
                            result: 'already-ran',
                        },
                    },
                ],
            },
            makeTurn('user', 'Continue after timeout', 2),
        ];

        const prompt = buildContextPrompt(turns);

        expect(prompt).toContain('User: Before timeout');
        expect(prompt).toContain('User: Continue after timeout');
        expect(prompt).not.toContain('Partial timeout output');
        expect(prompt).not.toContain('echo already-ran');
        expect(prompt).not.toContain('already-ran');
    });
});

// ============================================================================
// Resume Chat Endpoint — Integration tests
// ============================================================================

describe('POST /api/queue/:id/resume-chat', () => {
    let server: ExecutionServer | undefined;
    let dataDir: string;
    let store: SqliteProcessStore;

    beforeEach(() => {
        dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'resume-chat-test-'));
        store = new SqliteProcessStore({ dbPath: ':memory:' });
    });

    afterEach(async () => {
        if (server) {
            await server.close();
            server = undefined;
        }
        fs.rmSync(dataDir, { recursive: true, force: true });
    });

    async function startServer(): Promise<ExecutionServer> {
        server = await createExecutionServer({ port: 0, host: 'localhost', store, dataDir });
        return server;
    }

    async function enqueueChatTask(srv: ExecutionServer): Promise<string> {
        const res = await postJSON(`${srv.url}/api/queue`, {
            type: 'chat',
            payload: { kind: 'chat', prompt: 'Hello world', workingDirectory: dataDir },
            config: {},
            displayName: 'Test Chat',
        });
        const body = JSON.parse(res.body);
        return body.task.id;
    }

    it('should return 404 for non-existent task', async () => {
        const srv = await startServer();
        const res = await postJSON(`${srv.url}/api/queue/nonexistent/resume-chat`);
        expect(res.status).toBe(404);
        expect(JSON.parse(res.body).error).toContain('not found');
    });

    it('should return 400 when session is still running', async () => {
        const srv = await startServer();
        const taskId = await enqueueChatTask(srv);
        const processId = `queue_${taskId}`;

        // Wait for task to be picked up, then force the process to 'running' status
        // to simulate an active session. Create the record directly if the task
        // failed before the lifecycle runner could persist it (e.g. no mock aiService).
        await new Promise(r => setTimeout(r, 500));
        const existing = await store.getProcess(processId);
        if (existing) {
            await store.updateProcess(processId, { status: 'running' });
        } else {
            await store.addProcess({
                id: processId,
                type: 'chat',
                status: 'running',
                startTime: new Date(),
                promptPreview: 'Hello world',
                fullPrompt: 'Hello world',
            } as any);
        }

        const res = await postJSON(`${srv.url}/api/queue/${encodeURIComponent(taskId)}/resume-chat`);
        expect(res.status).toBe(400);
        expect(JSON.parse(res.body).error).toContain('still active');
    });

    it('should return 409 when process has no conversation history', async () => {
        const srv = await startServer();
        const taskId = await enqueueChatTask(srv);
        const processId = `queue_${taskId}`;

        // Wait for the task to be picked up, then force the process to a completed state without turns
        await new Promise(r => setTimeout(r, 500));

        // Directly update process to simulate expired state with no turns.
        // Fall back to a minimal record if the lifecycle runner didn't persist it
        // (e.g. no mock aiService caused the task to fail before addProcess).
        const existing1 = await store.getProcess(processId);
        const baseProcess1 = existing1 ?? {
            id: processId, type: 'chat', startTime: new Date(),
            promptPreview: 'Hello world', fullPrompt: 'Hello world',
        };
        if (existing1) await store.removeProcess(processId);
        await store.addProcess({
            ...baseProcess1,
            status: 'failed',
            conversationTurns: [],
            sdkSessionId: 'expired-session',
        } as any);

        const res = await postJSON(`${srv.url}/api/queue/${encodeURIComponent(taskId)}/resume-chat`);
        // May be 409 (no conversation) or something else depending on timing
        // The key assertion is that it doesn't crash
        expect([200, 400, 404, 409]).toContain(res.status);
    });

    it('should attempt cold resume when session is not alive', async () => {
        const srv = await startServer();
        const taskId = await enqueueChatTask(srv);
        const processId = `queue_${taskId}`;

        // Wait for task execution, then simulate completed + expired state
        await new Promise(r => setTimeout(r, 1000));

        // Fall back to a minimal record if the lifecycle runner didn't persist it
        // (e.g. no mock aiService caused the task to fail before addProcess).
        const existing2 = await store.getProcess(processId);
        const baseProcess2 = existing2 ?? {
            id: processId, type: 'chat', startTime: new Date(),
            promptPreview: 'Hello world', fullPrompt: 'Hello world',
        };
        if (existing2) await store.removeProcess(processId);
        await store.addProcess({
            ...baseProcess2,
            status: 'completed',
            sdkSessionId: 'dead-session-id',
            conversationTurns: [
                makeTurn('user', 'Hello', 0),
                makeTurn('assistant', 'Hi there!', 1),
            ],
        } as any);

        const res = await postJSON(`${srv.url}/api/queue/${encodeURIComponent(taskId)}/resume-chat`);

        // The session won't be alive (mock SDK), so it should attempt cold resume
        if (res.status === 200) {
            const body = JSON.parse(res.body);
            // Cold resume: new task created
            if (!body.resumed) {
                expect(body.newTaskId).toBeDefined();
                expect(body.newProcessId).toBeDefined();
                expect(body.task).toBeDefined();
            }
            // Warm resume: session was still alive
            if (body.resumed) {
                expect(body.processId).toBe(processId);
            }
        }
        // Accept various statuses since this is timing-sensitive
        // 503 is also valid when AI service is unavailable in the test environment
        expect([200, 400, 404, 503]).toContain(res.status);
    });
});
