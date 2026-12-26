/**
 * Verifies that when a follow-up message falls through to the fallback enqueue
 * path (no parent task found), the workspaceId is propagated from process metadata
 * into the new task payload so ChatExecutor can inject work item tools.
 */

import { describe, it, expect, beforeAll, afterAll, vi, beforeEach } from 'vitest';
import * as http from 'http';
import { createRouter } from '../../../src/server/shared/router';
import type { ApiRouteContext } from '../../../src/server/routes/api-shared';
import { registerChatMessageTestRoutes } from '../helpers/chat-message-routes';
import type { Route } from '../../../src/server/types';
import { createMockProcessStore } from '../helpers/mock-process-store';
import type { MockProcessStore } from '../helpers/mock-process-store';
import type { QueueExecutorBridge } from '../../../src/server/core/api-handler';
import type { CreateTaskInput } from '@plusplusoneplusplus/forge';

// ============================================================================
// Mocks
// ============================================================================

// Prevent real memory recording
vi.mock('../../../src/server/memory/conversation-recorder', () => ({
    recordUserMessage: vi.fn(),
}));

// Stub attachment processing
vi.mock('@plusplusoneplusplus/coc-native', async importOriginal => ({
    ...await importOriginal<typeof import('@plusplusoneplusplus/coc-native')>(),
    processMessageAttachments: vi.fn().mockReturnValue({
        sdkAttachments: [],
        validatedImages: undefined,
        fileAttachmentMeta: undefined,
        textContext: undefined,
    }),
    hasAttachments: vi.fn().mockReturnValue(false),
    saveImagesToTempFiles: vi.fn(),
    cleanupTempDir: vi.fn(),
    isImageDataUrl: vi.fn().mockReturnValue(false),
}));

// Stub SSE handler
vi.mock('../../../src/server/streaming/sse-handler', () => ({
    emitMessageQueued: vi.fn(),
    emitPendingMessageAdded: vi.fn(),
    emitMessageSteering: vi.fn(),
}));

// ============================================================================
// Helpers
// ============================================================================

function request(
    baseUrl: string,
    urlPath: string,
    options: { method?: string; body?: string; headers?: Record<string, string> } = {},
): Promise<{ status: number; body: string; json: () => any }> {
    return new Promise((resolve, reject) => {
        const parsed = new URL(urlPath, baseUrl);
        const req = http.request(
            {
                hostname: parsed.hostname,
                port: parsed.port,
                path: parsed.pathname + parsed.search,
                method: options.method || 'GET',
                headers: { 'Content-Type': 'application/json', ...options.headers },
            },
            (res) => {
                const chunks: Buffer[] = [];
                res.on('data', (chunk) => chunks.push(chunk));
                res.on('end', () => {
                    const bodyStr = Buffer.concat(chunks).toString('utf-8');
                    resolve({
                        status: res.statusCode || 0,
                        body: bodyStr,
                        json: () => JSON.parse(bodyStr),
                    });
                });
            },
        );
        req.on('error', reject);
        if (options.body) req.write(options.body);
        req.end();
    });
}

// ============================================================================
// Tests
// ============================================================================

describe('api-process-routes fallback enqueue — workspaceId propagation', () => {
    let server: http.Server;
    let baseUrl: string;
    let store: MockProcessStore;
    let enqueueMock: ReturnType<typeof vi.fn>;
    let findTaskByProcessIdMock: ReturnType<typeof vi.fn>;

    beforeAll(async () => {
        store = createMockProcessStore();
        enqueueMock = vi.fn().mockResolvedValue('new-task-id');
        findTaskByProcessIdMock = vi.fn();

        const bridge: QueueExecutorBridge = {
            executeFollowUp: vi.fn().mockResolvedValue(undefined),
            isSessionAlive: vi.fn().mockResolvedValue(true),
            enqueue: enqueueMock,
            findTaskByProcessId: findTaskByProcessIdMock,
        };

        const routes: Route[] = [];
        const apiCtx: ApiRouteContext = {
            routes,
            store,
            bridge,
            dataDir: '/tmp/test-coc',
            gitOpsStore: {} as any,
        };
        registerChatMessageTestRoutes(routes, apiCtx);

        const router = createRouter({ routes });
        server = http.createServer(router);

        await new Promise<void>((resolve) => {
            server.listen(0, '127.0.0.1', () => resolve());
        });

        const addr = server.address() as { port: number };
        baseUrl = `http://127.0.0.1:${addr.port}`;
    });

    afterAll(async () => {
        await new Promise<void>((resolve) => server.close(() => resolve()));
    });

    beforeEach(() => {
        store.processes.clear();
        enqueueMock.mockClear();
        findTaskByProcessIdMock.mockReset().mockReturnValue(undefined);
    });

    it('propagates workspaceId from process metadata in fallback enqueue payload', async () => {
        await store.addProcess({
            id: 'proc-ws',
            type: 'chat',
            status: 'completed',
            startTime: new Date(),
            promptPreview: 'initial',
            workingDirectory: '/home/user/project',
            metadata: { type: 'chat', workspaceId: 'ws-abc-123' },
            conversationTurns: [
                { role: 'user', content: 'Hello', timestamp: new Date(), turnIndex: 0, timeline: [] },
            ],
        });

        await request(baseUrl, '/api/processes/proc-ws/message', {
            method: 'POST',
            body: JSON.stringify({ content: 'create a work item' }),
        });

        expect(enqueueMock).toHaveBeenCalledTimes(1);
        const input: CreateTaskInput = enqueueMock.mock.calls[0][0];
        expect(input.payload).toEqual(
            expect.objectContaining({
                workspaceId: 'ws-abc-123',
                workingDirectory: '/home/user/project',
            }),
        );
    });

    it('passes undefined workspaceId when process has no metadata', async () => {
        await store.addProcess({
            id: 'proc-no-meta',
            type: 'chat',
            status: 'completed',
            startTime: new Date(),
            promptPreview: 'initial',
            conversationTurns: [
                { role: 'user', content: 'Hello', timestamp: new Date(), turnIndex: 0, timeline: [] },
            ],
        });

        await request(baseUrl, '/api/processes/proc-no-meta/message', {
            method: 'POST',
            body: JSON.stringify({ content: 'just a message' }),
        });

        expect(enqueueMock).toHaveBeenCalledTimes(1);
        const input: CreateTaskInput = enqueueMock.mock.calls[0][0];
        expect(input.payload.workspaceId).toBeUndefined();
    });

    it('refuses a model override that does not fit the chat agent and queues nothing', async () => {
        await store.addProcess({
            id: 'proc-claude-invalid-model',
            type: 'chat',
            status: 'completed',
            startTime: new Date(),
            promptPreview: 'initial',
            metadata: { type: 'chat', provider: 'claude', model: 'haiku' },
            conversationTurns: [
                { role: 'user', content: 'Hello', timestamp: new Date(), turnIndex: 0, timeline: [] },
            ],
        });

        const res = await request(baseUrl, '/api/processes/proc-claude-invalid-model/message', {
            method: 'POST',
            body: JSON.stringify({ content: 'continue', model: 'gpt-5.5', reasoningEffort: 'high' }),
        });

        expect(res.status).toBe(400);
        expect(res.json().error).toBe("The model gpt-5.5 can't be used with Claude. Pick one of Claude's models, or leave the model out.");
        expect(enqueueMock).not.toHaveBeenCalled();
    });

    it('keeps reasoning effort with a fitting model override in fallback enqueue payloads', async () => {
        await store.addProcess({
            id: 'proc-claude-valid-model',
            type: 'chat',
            status: 'completed',
            startTime: new Date(),
            promptPreview: 'initial',
            metadata: { type: 'chat', provider: 'claude', model: 'haiku' },
            conversationTurns: [
                { role: 'user', content: 'Hello', timestamp: new Date(), turnIndex: 0, timeline: [] },
            ],
        });

        const res = await request(baseUrl, '/api/processes/proc-claude-valid-model/message', {
            method: 'POST',
            body: JSON.stringify({ content: 'continue', model: 'claude-sonnet-4.6', reasoningEffort: 'high' }),
        });

        expect(res.status).toBe(202);
        expect(enqueueMock).toHaveBeenCalledTimes(1);
        const input: CreateTaskInput = enqueueMock.mock.calls[0][0];
        expect(input.payload.model).toBe('claude-sonnet-4.6');
        expect(input.payload.reasoningEffort).toBe('high');
        expect(input.config).toEqual({ reasoningEffort: 'high' });
    });

    it('refuses a model override that does not fit the chat agent and buffers nothing', async () => {
        findTaskByProcessIdMock.mockReturnValue({ status: 'running' });
        await store.addProcess({
            id: 'proc-claude-running',
            type: 'chat',
            status: 'running',
            startTime: new Date(),
            promptPreview: 'initial',
            metadata: { type: 'chat', provider: 'claude', model: 'haiku' },
            conversationTurns: [
                { role: 'user', content: 'Hello', timestamp: new Date(), turnIndex: 0, timeline: [] },
            ],
        });

        const res = await request(baseUrl, '/api/processes/proc-claude-running/message', {
            method: 'POST',
            body: JSON.stringify({ content: 'queued follow-up', model: 'gpt-5.5', reasoningEffort: 'high' }),
        });

        expect(res.status).toBe(400);
        expect(res.json().error).toBe("The model gpt-5.5 can't be used with Claude. Pick one of Claude's models, or leave the model out.");
        expect(enqueueMock).not.toHaveBeenCalled();
        expect(store.processes.get('proc-claude-running')?.pendingMessages ?? []).toHaveLength(0);
    });

    it('buffers pending messages with a fitting model override and its reasoning effort', async () => {
        findTaskByProcessIdMock.mockReturnValue({ status: 'running' });
        await store.addProcess({
            id: 'proc-claude-running-valid',
            type: 'chat',
            status: 'running',
            startTime: new Date(),
            promptPreview: 'initial',
            metadata: { type: 'chat', provider: 'claude', model: 'haiku' },
            conversationTurns: [
                { role: 'user', content: 'Hello', timestamp: new Date(), turnIndex: 0, timeline: [] },
            ],
        });

        const res = await request(baseUrl, '/api/processes/proc-claude-running-valid/message', {
            method: 'POST',
            body: JSON.stringify({ content: 'queued follow-up', model: 'claude-sonnet-4.6', reasoningEffort: 'high' }),
        });

        expect(res.status).toBe(202);
        expect(enqueueMock).not.toHaveBeenCalled();
        const pendingMessage = store.processes.get('proc-claude-running-valid')?.pendingMessages?.[0] as any;
        expect(pendingMessage).toEqual(expect.objectContaining({
            content: 'queued follow-up',
            // displayContent is what the bubble renders, so it also carries the
            // mode directive this turn will be sent with.
            displayContent: expect.stringContaining('queued follow-up'),
            reasoningEffort: 'high',
        }));
        expect(pendingMessage.displayContent).toContain('<coc-read-only-mode>');
        expect(pendingMessage.model).toBe('claude-sonnet-4.6');
    });
});
