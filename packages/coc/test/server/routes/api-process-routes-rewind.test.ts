/**
 * POST /api/processes/:id/turns/:turnIndex/rewind — Rewind Route Tests (AC-03)
 *
 * Validates the destructive in-place rewind endpoint: provider/idle/eligibility
 * guards (all typed), the SDK-truncate-FIRST then CoC-hard-delete ordering, the
 * removed-message composer-restore payload, warm-client eviction, and the
 * turn-rewound WebSocket broadcast.
 */

import { registerTurnActionTestRoutes } from '../helpers/turn-actions-routes';
import { describe, it, expect, beforeAll, afterAll, vi, beforeEach } from 'vitest';
import * as http from 'http';
import { createRouter } from '../../../src/server/shared/router';
import { registerApiProcessRoutes } from '../../../src/server/routes/api-process-routes';
import { registerChatMessageTestRoutes } from '../helpers/chat-message-routes';
import type { Route } from '../../../src/server/types';
import { createMockProcessStore } from '../helpers/mock-process-store';
import type { MockProcessStore } from '../helpers/mock-process-store';
import type { QueueExecutorBridge } from '../../../src/server/queue/queue-executor-bridge';

// ============================================================================
// Mocks
// ============================================================================

const mockRewindSession = vi.fn();
const mockEvictWarm = vi.fn();
/** Providers the stub registry knows about; records which key the route asked for. */
const registeredProviders = new Set(['copilot', 'claude', 'opencode', 'codex']);
const requestedProviders: string[] = [];

// Provide a stubbed sdkServiceRegistry while keeping the REAL
// isRewindUnsupportedError guard (the endpoint imports both). The registry is
// provider-aware so the tests can assert the route resolves the service from
// `metadata.provider` rather than a hardcoded copilot key.
vi.mock('@plusplusoneplusplus/coc-agent-sdk', async () => {
    const actual = await vi.importActual('@plusplusoneplusplus/coc-agent-sdk');
    return {
        ...actual as object,
        sdkServiceRegistry: {
            get: (name: string) => {
                requestedProviders.push(name);
                if (!registeredProviders.has(name)) return undefined;
                return { rewindSession: mockRewindSession, evictWarm: mockEvictWarm };
            },
        },
    };
});

// Stub SSE handler (unused by this route but imported by the module).
vi.mock('../../../src/server/streaming/sse-handler', () => ({
    emitMessageQueued: vi.fn(),
    emitPendingMessageAdded: vi.fn(),
    emitMessageSteering: vi.fn(),
}));

vi.mock('../../../src/server/core/attachment-utils', async importOriginal => ({
    ...await importOriginal<typeof import('../../../src/server/core/attachment-utils')>(),
    processMessageAttachments: vi.fn().mockReturnValue({
        sdkAttachments: [],
        validatedImages: undefined,
        fileAttachmentMeta: undefined,
        textContext: undefined,
    }),
    hasAttachments: vi.fn().mockReturnValue(false),
}));

vi.mock('../../../src/server/core/image-utils', async importOriginal => ({
    ...await importOriginal<typeof import('../../../src/server/core/image-utils')>(),
    saveImagesToTempFiles: vi.fn(),
    cleanupTempDir: vi.fn(),
    isImageDataUrl: vi.fn().mockReturnValue(false),
}));

vi.mock('../../../src/server/memory/conversation-recorder', () => ({
    recordUserMessage: vi.fn(),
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

/** Seed a settled copilot conversation: user(0) / assistant(1) / user(2) / assistant(3). */
async function seedConversation(store: MockProcessStore, id = 'proc-1'): Promise<void> {
    await store.addProcess({
        id,
        type: 'chat',
        status: 'completed',
        startTime: new Date(),
        promptPreview: 'hello',
        sdkSessionId: 'sdk-session-1',
        metadata: { type: 'chat', workspaceId: 'ws-test', provider: 'copilot' },
        workingDirectory: '/tmp/project',
        conversationTurns: [
            { role: 'user', content: 'first', timestamp: new Date(), turnIndex: 0, timeline: [], sdkEventId: 'evt-0' },
            { role: 'assistant', content: 'reply 1', timestamp: new Date(), turnIndex: 1, timeline: [] },
            { role: 'user', content: 'second', timestamp: new Date(), turnIndex: 2, timeline: [], images: ['data:image/png;base64,AAA'], sdkEventId: 'evt-2' },
            { role: 'assistant', content: 'reply 2', timestamp: new Date(), turnIndex: 3, timeline: [] },
        ],
    } as any);
}

// ============================================================================
// Tests
// ============================================================================

describe('POST /api/processes/:id/turns/:turnIndex/rewind', () => {
    let server: http.Server;
    let baseUrl: string;
    let store: MockProcessStore;
    let broadcastSpy: ReturnType<typeof vi.fn>;
    let bridge: QueueExecutorBridge;

    beforeAll(async () => {
        store = createMockProcessStore();
        broadcastSpy = vi.fn();
        const getWsServer = () => ({ broadcastProcessEvent: broadcastSpy });
        bridge = {
            enqueue: vi.fn().mockResolvedValue('task-follow-up'),
            executeFollowUp: vi.fn(),
            isSessionAlive: vi.fn().mockResolvedValue(true),
            findTaskByProcessId: vi.fn(),
            steerProcess: vi.fn(),
        } as unknown as QueueExecutorBridge;

        const routes: Route[] = [];
        const apiCtx: Parameters<typeof registerApiProcessRoutes>[0] = {
            routes,
            store,
            bridge,
            dataDir: '/tmp/test-coc',
            gitOpsStore: {} as any,
            getWsServer: getWsServer as any,
            getLiveFeatureFlags: () => ({
                excalidrawEnabled: false,
                canvasEnabled: false,
                kustoEnabled: false,
                chatStyleSelectorEnabled: false,
                chatProviderSwitchingEnabled: true,
                defaultChatStyle: 'default',
            }),
        };
        registerApiProcessRoutes(apiCtx);
        registerChatMessageTestRoutes(routes, apiCtx);
        registerTurnActionTestRoutes(routes, { store, getWsServer: getWsServer as any });

        const router = createRouter({ routes });
        server = http.createServer(router);
        await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
        const addr = server.address() as { port: number };
        baseUrl = `http://127.0.0.1:${addr.port}`;
    });

    afterAll(async () => {
        await new Promise<void>((resolve) => server.close(() => resolve()));
    });

    beforeEach(() => {
        store.processes.clear();
        mockRewindSession.mockReset();
        mockEvictWarm.mockReset();
        broadcastSpy.mockClear();
        requestedProviders.length = 0;
        registeredProviders.add('codex');
        (store.truncateConversationTurns as ReturnType<typeof vi.fn>).mockClear();
        vi.mocked(bridge.enqueue!).mockReset().mockResolvedValue('task-follow-up');
        vi.mocked(bridge.findTaskByProcessId!).mockReset();
        vi.mocked(bridge.steerProcess!).mockReset();
        vi.mocked(bridge.isSessionAlive).mockReset().mockResolvedValue(true);
    });

    it('returns 404 when the process does not exist', async () => {
        const res = await request(baseUrl, '/api/processes/nope/turns/0/rewind', { method: 'POST', body: '{}' });
        expect(res.status).toBe(404);
        expect(mockRewindSession).not.toHaveBeenCalled();
    });

    it('rewinds a copilot conversation: truncates SDK FIRST, hard-deletes CoC turns, returns the restored message', async () => {
        await seedConversation(store);
        mockRewindSession.mockResolvedValue({ eventsRemoved: 2, upToEventId: 'evt-2' });

        const res = await request(baseUrl, '/api/processes/proc-1/turns/2/rewind', { method: 'POST', body: '{}' });

        expect(res.status).toBe(200);
        const data = res.json();
        // Composer-restore payload from the removed user turn (text + images).
        expect(data.restored.content).toBe('second');
        expect(data.restored.images).toEqual(['data:image/png;base64,AAA']);
        expect(data.turnsRemoved).toBe(2); // turns 2 and 3

        // SDK truncation anchored on the target user turn's captured event id.
        expect(mockRewindSession).toHaveBeenCalledWith('sdk-session-1', 'evt-2');
        // CoC hard-delete happened at the target index.
        expect(store.truncateConversationTurns).toHaveBeenCalledWith('proc-1', 2);

        // Surviving turns are exactly the ones before the target.
        const after = await store.getProcess('proc-1');
        expect(after?.conversationTurns?.map(t => t.turnIndex)).toEqual([0, 1]);
    });

    it('invalidates the warm client and broadcasts turn-rewound on success', async () => {
        await seedConversation(store);
        mockRewindSession.mockResolvedValue({ eventsRemoved: 2, upToEventId: 'evt-2' });

        await request(baseUrl, '/api/processes/proc-1/turns/2/rewind', { method: 'POST', body: '{}' });

        expect(mockEvictWarm).toHaveBeenCalledWith({ warmKey: 'proc-1' });
        expect(broadcastSpy).toHaveBeenCalledWith(
            expect.objectContaining({ type: 'turn-rewound', processId: 'proc-1', turnIndex: 2, turnsRemoved: 2 }),
        );
    });

    it('restores text only when the rewound turn has no images', async () => {
        await seedConversation(store);
        mockRewindSession.mockResolvedValue({ eventsRemoved: 4, upToEventId: 'evt-0' });

        const res = await request(baseUrl, '/api/processes/proc-1/turns/0/rewind', { method: 'POST', body: '{}' });

        expect(res.status).toBe(200);
        const data = res.json();
        expect(data.restored.content).toBe('first');
        expect(data.restored.images).toBeUndefined();
        expect(data.turnsRemoved).toBe(4); // whole conversation
        const after = await store.getProcess('proc-1');
        expect(after?.conversationTurns).toEqual([]);
    });

    it('rewinds a claude conversation: swaps the forked session id in place and records rewindHistory', async () => {
        await seedConversation(store, 'proc-claude');
        store.processes.set('proc-claude', {
            ...store.processes.get('proc-claude')!,
            metadata: { type: 'chat', workspaceId: 'ws-test', provider: 'claude' } as any,
        });
        mockRewindSession.mockResolvedValue({ eventsRemoved: 2, upToEventId: 'evt-2', newSessionId: 'sdk-forked' });

        const res = await request(baseUrl, '/api/processes/proc-claude/turns/2/rewind', { method: 'POST', body: '{}' });

        expect(res.status).toBe(200);
        // Service resolved from metadata.provider, not a hardcoded copilot key.
        expect(requestedProviders).toContain('claude');
        expect(requestedProviders).not.toContain('copilot');

        const after = await store.getProcess('proc-claude');
        // Same process, forked session id swapped in place — no new CoC chat.
        expect(after?.sdkSessionId).toBe('sdk-forked');
        expect(after?.conversationTurns?.map(t => t.turnIndex)).toEqual([0, 1]);
        // Pre-rewind session id kept for recovery/debugging.
        expect((after?.metadata as any).rewindHistory).toEqual([
            expect.objectContaining({ previousSessionId: 'sdk-session-1', newSessionId: 'sdk-forked', turnIndex: 2 }),
        ]);
        expect(mockEvictWarm).toHaveBeenCalledWith({ warmKey: 'proc-claude' });
    });

    it('rewinds an opencode conversation in place and leaves sdkSessionId unchanged', async () => {
        await seedConversation(store, 'proc-oc');
        store.processes.set('proc-oc', {
            ...store.processes.get('proc-oc')!,
            metadata: { type: 'chat', workspaceId: 'ws-test', provider: 'opencode' } as any,
        });
        mockRewindSession.mockResolvedValue({ eventsRemoved: 0, upToEventId: 'evt-2' });

        const res = await request(baseUrl, '/api/processes/proc-oc/turns/2/rewind', { method: 'POST', body: '{}' });

        expect(res.status).toBe(200);
        expect(requestedProviders).toContain('opencode');
        expect(mockRewindSession).toHaveBeenCalledWith('sdk-session-1', 'evt-2');

        const after = await store.getProcess('proc-oc');
        expect(after?.sdkSessionId).toBe('sdk-session-1');
        expect((after?.metadata as any).rewindHistory).toBeUndefined();
        expect(after?.conversationTurns?.map(t => t.turnIndex)).toEqual([0, 1]);
    });

    it('returns 409 REWIND_UNSUPPORTED for codex, sourced from the thrown error, and touches neither store', async () => {
        await seedConversation(store, 'proc-codex');
        store.processes.set('proc-codex', {
            ...store.processes.get('proc-codex')!,
            metadata: { type: 'chat', workspaceId: 'ws-test', provider: 'codex' } as any,
        });
        const err: any = new Error("Rewind is not supported for provider 'codex'.");
        err.code = 'REWIND_UNSUPPORTED';
        mockRewindSession.mockRejectedValue(err);

        const res = await request(baseUrl, '/api/processes/proc-codex/turns/2/rewind', { method: 'POST', body: '{}' });

        expect(res.status).toBe(409);
        expect(res.json().code).toBe('REWIND_UNSUPPORTED');
        // The route asked the codex service (no hardcoded provider allow-list)...
        expect(requestedProviders).toContain('codex');
        // ...and the thrown error stopped everything before any CoC deletion.
        expect(store.truncateConversationTurns).not.toHaveBeenCalled();
        const after = await store.getProcess('proc-codex');
        expect(after?.conversationTurns?.length).toBe(4);
    });

    it('returns 409 REWIND_UNSUPPORTED when no SDK service is registered for the provider', async () => {
        await seedConversation(store, 'proc-unreg');
        store.processes.set('proc-unreg', {
            ...store.processes.get('proc-unreg')!,
            metadata: { type: 'chat', workspaceId: 'ws-test', provider: 'codex' } as any,
        });
        registeredProviders.delete('codex');

        const res = await request(baseUrl, '/api/processes/proc-unreg/turns/2/rewind', { method: 'POST', body: '{}' });

        expect(res.status).toBe(409);
        expect(res.json().code).toBe('REWIND_UNSUPPORTED');
        expect(mockRewindSession).not.toHaveBeenCalled();
        expect(store.truncateConversationTurns).not.toHaveBeenCalled();
    });

    it('rejects a running conversation with CONVERSATION_NOT_IDLE', async () => {
        await seedConversation(store, 'proc-run');
        store.processes.set('proc-run', { ...store.processes.get('proc-run')!, status: 'running' });

        const res = await request(baseUrl, '/api/processes/proc-run/turns/2/rewind', { method: 'POST', body: '{}' });

        expect(res.status).toBe(409);
        expect(res.json().code).toBe('CONVERSATION_NOT_IDLE');
        expect(mockRewindSession).not.toHaveBeenCalled();
    });

    it('rejects a conversation with buffered pending messages as not idle', async () => {
        await seedConversation(store, 'proc-pending');
        store.processes.set('proc-pending', {
            ...store.processes.get('proc-pending')!,
            pendingMessages: [{ id: 'p1', content: 'queued', createdAt: new Date().toISOString() }] as any,
        });

        const res = await request(baseUrl, '/api/processes/proc-pending/turns/2/rewind', { method: 'POST', body: '{}' });

        expect(res.status).toBe(409);
        expect(res.json().code).toBe('CONVERSATION_NOT_IDLE');
        expect(mockRewindSession).not.toHaveBeenCalled();
    });

    it('exposes a busy reservation while rewinding and rejects an overlapping provider switch', async () => {
        await seedConversation(store, 'proc-overlap-rewind-first');
        let releaseRewind!: () => void;
        mockRewindSession.mockImplementation(() => new Promise(resolve => {
            releaseRewind = () => resolve({ eventsRemoved: 2, upToEventId: 'evt-2' });
        }));

        const rewindRequest = request(
            baseUrl,
            '/api/processes/proc-overlap-rewind-first/turns/2/rewind',
            { method: 'POST', body: '{}' },
        );
        await vi.waitFor(() => expect(mockRewindSession).toHaveBeenCalledOnce());

        const reserved = await store.getProcess('proc-overlap-rewind-first');
        expect(reserved?.status).toBe('running');
        expect(reserved?.metadata?.rewind).toMatchObject({
            state: 'running',
            priorStatus: 'completed',
            turnIndex: 2,
        });

        const providerSwitch = await request(
            baseUrl,
            '/api/processes/proc-overlap-rewind-first/message',
            { method: 'POST', body: JSON.stringify({ content: 'switch', provider: 'codex' }) },
        );
        expect(providerSwitch.status).toBe(409);
        expect(providerSwitch.json().code).toBe('PROVIDER_SWITCH_REQUIRES_IDLE');
        expect(bridge.enqueue).not.toHaveBeenCalled();

        releaseRewind();
        expect((await rewindRequest).status).toBe(200);
        const settled = await store.getProcess('proc-overlap-rewind-first');
        expect(settled?.status).toBe('completed');
        expect(settled?.metadata?.rewind).toBeUndefined();
    });

    it('holds the busy reservation until the CoC turn mutation finishes', async () => {
        await seedConversation(store, 'proc-store-mutation');
        mockRewindSession.mockResolvedValue({ eventsRemoved: 2, upToEventId: 'evt-2' });
        let releaseTruncate!: () => void;
        vi.mocked(store.truncateConversationTurns!).mockImplementationOnce(() => new Promise(resolve => {
            releaseTruncate = () => resolve({ removed: [], allTurns: [] });
        }));

        const rewindRequest = request(
            baseUrl,
            '/api/processes/proc-store-mutation/turns/2/rewind',
            { method: 'POST', body: '{}' },
        );
        await vi.waitFor(() => expect(store.truncateConversationTurns).toHaveBeenCalledOnce());

        const reserved = await store.getProcess('proc-store-mutation');
        expect(reserved?.status).toBe('running');
        expect(reserved?.metadata?.rewind).toMatchObject({ state: 'running', turnIndex: 2 });

        releaseTruncate();
        expect((await rewindRequest).status).toBe(200);
        const settled = await store.getProcess('proc-store-mutation');
        expect(settled?.status).toBe('completed');
        expect(settled?.metadata?.rewind).toBeUndefined();
    });

    it('restores the terminal status before an overlapping same-provider follow-up is admitted', async () => {
        await seedConversation(store, 'proc-rewind-follow-up');
        let releaseRewind!: () => void;
        mockRewindSession.mockImplementation(() => new Promise(resolve => {
            releaseRewind = () => resolve({ eventsRemoved: 2, upToEventId: 'evt-2' });
        }));

        const rewindRequest = request(
            baseUrl,
            '/api/processes/proc-rewind-follow-up/turns/2/rewind',
            { method: 'POST', body: '{}' },
        );
        await vi.waitFor(() => expect(mockRewindSession).toHaveBeenCalledOnce());
        const followUpRequest = request(
            baseUrl,
            '/api/processes/proc-rewind-follow-up/message',
            { method: 'POST', body: JSON.stringify({ content: 'continue', provider: 'copilot' }) },
        );

        releaseRewind();
        expect((await rewindRequest).status).toBe(200);
        expect((await followUpRequest).status).toBe(202);
        expect(bridge.enqueue).toHaveBeenCalledOnce();
        const settled = await store.getProcess('proc-rewind-follow-up');
        expect(settled?.pendingMessages ?? []).toHaveLength(0);
        expect(settled?.conversationTurns?.at(-1)?.content).toContain('continue');
    });

    it('rejects rewind when it overlaps an admitted provider switch', async () => {
        await seedConversation(store, 'proc-overlap-switch-first');
        let releaseEnqueue!: () => void;
        vi.mocked(bridge.enqueue!).mockImplementation(async () => {
            vi.mocked(bridge.findTaskByProcessId!).mockReturnValue({
                id: 'task-follow-up',
                type: 'chat',
                status: 'running',
            } as any);
            await new Promise<void>(resolve => {
                releaseEnqueue = resolve;
            });
            return 'task-follow-up';
        });

        const providerSwitch = request(
            baseUrl,
            '/api/processes/proc-overlap-switch-first/message',
            { method: 'POST', body: JSON.stringify({ content: 'switch', provider: 'codex' }) },
        );
        await vi.waitFor(() => expect(bridge.enqueue).toHaveBeenCalledOnce());
        const rewindRequest = request(
            baseUrl,
            '/api/processes/proc-overlap-switch-first/turns/2/rewind',
            { method: 'POST', body: '{}' },
        );

        releaseEnqueue();
        expect((await providerSwitch).status).toBe(202);
        const rewindResponse = await rewindRequest;
        expect(rewindResponse.status).toBe(409);
        expect(rewindResponse.json().code).toBe('CONVERSATION_NOT_IDLE');
        expect(mockRewindSession).not.toHaveBeenCalled();
    });

    it('releases the rewind reservation when native rewind fails', async () => {
        await seedConversation(store, 'proc-native-failure');
        mockRewindSession.mockRejectedValueOnce(new Error('native failure'));

        const failed = await request(
            baseUrl,
            '/api/processes/proc-native-failure/turns/2/rewind',
            { method: 'POST', body: '{}' },
        );

        expect(failed.status).toBe(500);
        const settled = await store.getProcess('proc-native-failure');
        expect(settled?.status).toBe('completed');
        expect(settled?.metadata?.rewind).toBeUndefined();

        mockRewindSession.mockResolvedValueOnce({ eventsRemoved: 2, upToEventId: 'evt-2' });
        const retry = await request(
            baseUrl,
            '/api/processes/proc-native-failure/turns/2/rewind',
            { method: 'POST', body: '{}' },
        );
        expect(retry.status).toBe(200);
    });

    it('releases the rewind reservation when turn truncation fails', async () => {
        await seedConversation(store, 'proc-store-failure');
        mockRewindSession.mockResolvedValue({ eventsRemoved: 2, upToEventId: 'evt-2' });
        vi.mocked(store.truncateConversationTurns!).mockRejectedValueOnce(new Error('store failure'));

        const failed = await request(
            baseUrl,
            '/api/processes/proc-store-failure/turns/2/rewind',
            { method: 'POST', body: '{}' },
        );

        expect(failed.status).toBe(500);
        const settled = await store.getProcess('proc-store-failure');
        expect(settled?.status).toBe('completed');
        expect(settled?.metadata?.rewind).toBeUndefined();
    });

    it('returns 404 when the turn index does not exist', async () => {
        await seedConversation(store);
        const res = await request(baseUrl, '/api/processes/proc-1/turns/9/rewind', { method: 'POST', body: '{}' });
        expect(res.status).toBe(404);
        expect(mockRewindSession).not.toHaveBeenCalled();
    });

    it('rejects an assistant-turn target with TURN_NOT_REWINDABLE', async () => {
        await seedConversation(store);
        const res = await request(baseUrl, '/api/processes/proc-1/turns/1/rewind', { method: 'POST', body: '{}' });
        expect(res.status).toBe(400);
        expect(res.json().code).toBe('TURN_NOT_REWINDABLE');
        expect(mockRewindSession).not.toHaveBeenCalled();
    });

    it('rejects a user turn with no captured sdkEventId as TURN_NOT_REWINDABLE', async () => {
        await store.addProcess({
            id: 'proc-legacy',
            type: 'chat',
            status: 'completed',
            startTime: new Date(),
            promptPreview: 'hi',
            sdkSessionId: 'sdk-l',
            metadata: { type: 'chat', workspaceId: 'ws-test', provider: 'copilot' },
            conversationTurns: [
                { role: 'user', content: 'legacy', timestamp: new Date(), turnIndex: 0, timeline: [] }, // no sdkEventId
            ],
        } as any);

        const res = await request(baseUrl, '/api/processes/proc-legacy/turns/0/rewind', { method: 'POST', body: '{}' });
        expect(res.status).toBe(400);
        expect(res.json().code).toBe('TURN_NOT_REWINDABLE');
        expect(mockRewindSession).not.toHaveBeenCalled();
    });

    it('rejects rewind into an earlier provider segment before touching the active SDK session', async () => {
        await seedConversation(store, 'proc-switched');
        const seeded = store.processes.get('proc-switched')!;
        store.processes.set('proc-switched', {
            ...seeded,
            sdkSessionId: 'claude-session',
            metadata: { ...seeded.metadata, provider: 'claude' } as any,
            activeProviderSession: {
                provider: 'claude',
                sessionId: 'claude-session',
                segmentId: 'segment-b',
                firstTurnIndex: 2,
            },
            conversationTurns: seeded.conversationTurns?.map(turn => ({
                ...turn,
                provider: turn.turnIndex < 2 ? 'copilot' : 'claude',
                segmentId: turn.turnIndex < 2 ? 'segment-a' : 'segment-b',
            })),
        });

        const res = await request(baseUrl, '/api/processes/proc-switched/turns/0/rewind', { method: 'POST', body: '{}' });

        expect(res.status).toBe(409);
        expect(res.json()).toMatchObject({
            code: 'CROSS_PROVIDER_REWIND_UNAVAILABLE',
            error: 'This turn belongs to an earlier provider session. Cross-provider rewind is not available yet.',
        });
        expect(mockRewindSession).not.toHaveBeenCalled();
        expect(store.truncateConversationTurns).not.toHaveBeenCalled();
    });

    it('rewinds the active segment through its authoritative provider and session binding', async () => {
        await seedConversation(store, 'proc-bound');
        const seeded = store.processes.get('proc-bound')!;
        store.processes.set('proc-bound', {
            ...seeded,
            metadata: { ...seeded.metadata, provider: 'copilot' } as any,
            activeProviderSession: {
                provider: 'claude',
                sessionId: 'claude-session',
                segmentId: 'segment-b',
                firstTurnIndex: 2,
            },
            conversationTurns: seeded.conversationTurns?.map(turn => turn.turnIndex < 2
                ? { ...turn, provider: 'copilot', segmentId: 'segment-a' }
                : { ...turn, provider: 'claude', segmentId: 'segment-b' }),
        });
        mockRewindSession.mockResolvedValue({ eventsRemoved: 2, upToEventId: 'evt-2' });

        const res = await request(baseUrl, '/api/processes/proc-bound/turns/2/rewind', { method: 'POST', body: '{}' });

        expect(res.status).toBe(200);
        expect(requestedProviders).toContain('claude');
        expect(mockRewindSession).toHaveBeenCalledWith('claude-session', 'evt-2');
    });

    it('maps a thrown RewindUnsupportedError to 409 and leaves CoC turns intact', async () => {
        await seedConversation(store);
        const err: any = new Error('Rewind is not supported for provider.');
        err.code = 'REWIND_UNSUPPORTED'; // recognized by isRewindUnsupportedError across bundles
        mockRewindSession.mockRejectedValue(err);

        const res = await request(baseUrl, '/api/processes/proc-1/turns/2/rewind', { method: 'POST', body: '{}' });

        expect(res.status).toBe(409);
        expect(res.json().code).toBe('REWIND_UNSUPPORTED');
        // SDK threw → CoC turns must NOT be deleted.
        expect(store.truncateConversationTurns).not.toHaveBeenCalled();
        const after = await store.getProcess('proc-1');
        expect(after?.conversationTurns?.length).toBe(4);
    });

    it('returns 500 and leaves CoC turns intact when SDK truncation fails generically', async () => {
        await seedConversation(store);
        mockRewindSession.mockRejectedValue(new Error('resume failed: session missing'));

        const res = await request(baseUrl, '/api/processes/proc-1/turns/2/rewind', { method: 'POST', body: '{}' });

        expect(res.status).toBe(500);
        expect(store.truncateConversationTurns).not.toHaveBeenCalled();
        const after = await store.getProcess('proc-1');
        expect(after?.conversationTurns?.length).toBe(4);
    });
});
