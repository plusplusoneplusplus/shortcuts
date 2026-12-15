import { registerChatSettingsTestRoutes } from '../helpers/chat-settings-routes';
/**
 * POST /api/processes/:id/compact — Compact Route Tests (AC-04)
 *
 * Validates the conversation-compaction endpoint: the not-found / no-session /
 * idle / unsupported-provider guards, the optional customInstructions body
 * passthrough, the CompactResult JSON shape on the happy path, and generic
 * failure mapping. The CoC transcript is never rewritten by this route — it only
 * forwards to sdkService.compactSession and returns the result.
 */

import { describe, it, expect, beforeAll, afterAll, vi, beforeEach } from 'vitest';
import * as http from 'http';
import { createRouter } from '../../../src/server/shared/router';
import { registerApiProcessRoutes } from '../../../src/server/routes/api-process-routes';
import type { Route } from '../../../src/server/types';
import { createMockProcessStore } from '../helpers/mock-process-store';
import type { MockProcessStore } from '../helpers/mock-process-store';
import { CompactUnsupportedError } from '@plusplusoneplusplus/coc-agent-sdk';
import { chatReadDepsOf, registerChatReadTestRoutes } from '../../helpers/chat-read-routes';

// ============================================================================
// Mocks
// ============================================================================

const mockCompactSession = vi.fn();
const requestedProviders: string[] = [];

// Stub the SDK registry but keep the REAL isCompactUnsupportedError guard and the
// REAL CompactUnsupportedError class (the route imports the guard dynamically).
vi.mock('@plusplusoneplusplus/coc-agent-sdk', async () => {
    const actual = await vi.importActual('@plusplusoneplusplus/coc-agent-sdk');
    return {
        ...actual as object,
        sdkServiceRegistry: {
            getOrThrow: (provider: string) => {
                requestedProviders.push(provider);
                return { compactSession: mockCompactSession };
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

// ============================================================================
// Tests
// ============================================================================

describe('POST /api/processes/:id/compact', () => {
    let server: http.Server;
    let baseUrl: string;
    let store: MockProcessStore;

    beforeAll(async () => {
        store = createMockProcessStore();

        const routes: Route[] = [];
        {
            const readCtx: Parameters<typeof registerApiProcessRoutes>[0] = {
            routes,
            store,
            dataDir: '/tmp/test-coc',
            gitOpsStore: {} as any,
        };
            registerApiProcessRoutes(readCtx);
            registerChatReadTestRoutes(readCtx.routes, chatReadDepsOf(readCtx as any));
        }
        registerChatSettingsTestRoutes(routes, ({
            routes,
            store,
            dataDir: '/tmp/test-coc',
            gitOpsStore: {} as any,
        }) as any);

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
        mockCompactSession.mockReset();
        requestedProviders.length = 0;
    });

    it('returns 404 when process does not exist', async () => {
        const res = await request(baseUrl, '/api/processes/nonexistent/compact', {
            method: 'POST',
            body: '{}',
        });
        expect(res.status).toBe(404);
        expect(mockCompactSession).not.toHaveBeenCalled();
    });

    it('returns 400 when process has no sdkSessionId', async () => {
        await store.addProcess({
            id: 'no-sdk',
            type: 'chat',
            status: 'completed',
            startTime: new Date(),
            promptPreview: 'test',
        });

        const res = await request(baseUrl, '/api/processes/no-sdk/compact', {
            method: 'POST',
            body: '{}',
        });
        expect(res.status).toBe(400);
        expect(res.json().error).toContain('SDK session');
        expect(mockCompactSession).not.toHaveBeenCalled();
    });

    it('returns 409 when a turn is active (non-terminal status)', async () => {
        await store.addProcess({
            id: 'running-proc',
            type: 'chat',
            status: 'running',
            startTime: new Date(),
            promptPreview: 'busy',
            sdkSessionId: 'sdk-running',
            metadata: { type: 'chat', provider: 'copilot', workspaceId: 'ws-test' },
        });

        const res = await request(baseUrl, '/api/processes/running-proc/compact', {
            method: 'POST',
            body: '{}',
        });
        expect(res.status).toBe(409);
        expect(res.json().code).toBe('CONVERSATION_NOT_IDLE');
        expect(mockCompactSession).not.toHaveBeenCalled();
    });

    it('returns 409 when pending messages are buffered', async () => {
        await store.addProcess({
            id: 'pending-proc',
            type: 'chat',
            status: 'completed',
            startTime: new Date(),
            promptPreview: 'queued work',
            sdkSessionId: 'sdk-pending',
            metadata: { type: 'chat', provider: 'copilot', workspaceId: 'ws-test' },
            pendingMessages: [{ id: 'm1', content: 'hi', timestamp: new Date() }],
        } as any);

        const res = await request(baseUrl, '/api/processes/pending-proc/compact', {
            method: 'POST',
            body: '{}',
        });
        expect(res.status).toBe(409);
        expect(res.json().code).toBe('CONVERSATION_NOT_IDLE');
        expect(mockCompactSession).not.toHaveBeenCalled();
    });

    it('compacts an idle conversation and returns 200 with the CompactResult', async () => {
        await store.addProcess({
            id: 'proc-ok',
            type: 'chat',
            status: 'completed',
            startTime: new Date(),
            promptPreview: 'hello',
            sdkSessionId: 'sdk-123',
            metadata: { type: 'chat', provider: 'copilot', workspaceId: 'ws-test' },
        });

        // Capture the persisted process state at the moment compaction runs, to
        // prove the in-progress marking (AC-01) happens BEFORE the SDK call.
        let midFlight: { status?: string; compaction?: any } | undefined;
        mockCompactSession.mockImplementation(async () => {
            const p = store.processes.get('proc-ok');
            midFlight = { status: p?.status, compaction: (p?.metadata as any)?.compaction };
            return {
                success: true,
                tokensRemoved: 4200,
                messagesRemoved: 7,
                summaryContent: 'Summary of the conversation so far.',
            };
        });

        const res = await request(baseUrl, '/api/processes/proc-ok/compact', {
            method: 'POST',
            body: '{}',
        });

        expect(res.status).toBe(200);
        const data = res.json();
        expect(data).toEqual({
            success: true,
            tokensRemoved: 4200,
            messagesRemoved: 7,
            summaryContent: 'Summary of the conversation so far.',
        });
        // Empty body → customInstructions omitted (undefined).
        expect(mockCompactSession).toHaveBeenCalledWith('sdk-123', undefined);

        // While compacting: status flipped to a non-terminal value and the
        // compaction lifecycle recorded as running, with the prior terminal
        // status preserved for restoration.
        expect(midFlight?.status).toBe('running');
        expect(midFlight?.compaction).toMatchObject({ state: 'running', priorStatus: 'completed' });
        expect(typeof midFlight?.compaction?.startedAt).toBe('string');

        // After completion: prior terminal status restored, lifecycle marked
        // completed with the removed counts + a settle timestamp, and the rest of
        // the metadata preserved.
        const after = store.processes.get('proc-ok');
        expect(after?.status).toBe('completed');
        expect((after?.metadata as any)?.provider).toBe('copilot');
        expect((after?.metadata as any)?.compaction).toMatchObject({
            state: 'completed',
            priorStatus: 'completed',
            messagesRemoved: 7,
            tokensRemoved: 4200,
            summary: 'Summary of the conversation so far.',
        });
        expect(typeof (after?.metadata as any)?.compaction?.completedAt).toBe('string');

        // AC-03: a display-only assistant result turn is appended to the
        // transcript (not rewriting prior turns) so completion is visible beyond
        // the toast. It must be flagged display-only so prompt-history builders
        // exclude it from the model's replayed history.
        const resultTurns = after?.conversationTurns ?? [];
        expect(resultTurns).toHaveLength(1);
        const resultTurn = resultTurns[resultTurns.length - 1];
        expect(resultTurn.role).toBe('assistant');
        expect(resultTurn.displayOnly).toBe(true);
        expect(resultTurn.content).toBe('Context compacted — removed 7 messages, freed ~4200 tokens');
        // AC-01: the provider's summary is persisted verbatim as a sibling field
        // on the same turn — the counts line itself is untouched.
        expect((resultTurn as any).compactionSummary).toBe('Summary of the conversation so far.');
    });

    it('compacts only the authoritative active provider session and attributes the result turn', async () => {
        await store.addProcess({
            id: 'proc-active-binding',
            type: 'chat',
            status: 'completed',
            startTime: new Date(),
            promptPreview: 'hello',
            sdkSessionId: 'stale-copilot-session',
            metadata: { type: 'chat', provider: 'copilot', workspaceId: 'ws-test' },
            activeProviderSession: {
                provider: 'claude',
                sessionId: 'active-claude-session',
                segmentId: 'segment-claude',
                firstTurnIndex: 2,
            },
        });
        mockCompactSession.mockResolvedValue({ success: true, tokensRemoved: 10, messagesRemoved: 1 });

        const res = await request(baseUrl, '/api/processes/proc-active-binding/compact', {
            method: 'POST',
            body: '{}',
        });

        expect(res.status).toBe(200);
        expect(requestedProviders).toContain('claude');
        expect(mockCompactSession).toHaveBeenCalledWith('active-claude-session', undefined);
        expect(store.processes.get('proc-active-binding')?.conversationTurns?.at(-1)).toMatchObject({
            provider: 'claude',
            segmentId: 'segment-claude',
            displayOnly: true,
        });
    });

    it('stores the summary verbatim without truncating it', async () => {
        await store.addProcess({
            id: 'proc-long-summary',
            type: 'chat',
            status: 'completed',
            startTime: new Date(),
            promptPreview: 'hello',
            sdkSessionId: 'sdk-long-summary',
            metadata: { type: 'chat', provider: 'copilot', workspaceId: 'ws-test' },
        });

        const longSummary = `# Recap\n\n${'The user asked about compaction. '.repeat(500)}`;
        mockCompactSession.mockResolvedValue({
            success: true,
            tokensRemoved: 4200,
            messagesRemoved: 7,
            summaryContent: longSummary,
        });

        const res = await request(baseUrl, '/api/processes/proc-long-summary/compact', {
            method: 'POST',
            body: '{}',
        });

        expect(res.status).toBe(200);
        const after = store.processes.get('proc-long-summary');
        const turn = (after?.conversationTurns ?? [])[0] as any;
        expect(turn.compactionSummary).toBe(longSummary);
        expect((after?.metadata as any)?.compaction?.summary).toBe(longSummary);
    });

    it('stores no summary when the provider produced none (codex path)', async () => {
        await store.addProcess({
            id: 'proc-no-summary',
            type: 'chat',
            status: 'completed',
            startTime: new Date(),
            promptPreview: 'hello',
            sdkSessionId: 'sdk-no-summary',
            metadata: { type: 'chat', provider: 'codex', workspaceId: 'ws-test' },
        });

        // Codex omits summaryContent by design — its summary lives in the
        // rewritten rollout, so the result turn must carry no summary at all.
        mockCompactSession.mockResolvedValue({ success: true, tokensRemoved: 4200, messagesRemoved: 7 });

        const res = await request(baseUrl, '/api/processes/proc-no-summary/compact', {
            method: 'POST',
            body: '{}',
        });

        expect(res.status).toBe(200);
        const after = store.processes.get('proc-no-summary');
        const turn = (after?.conversationTurns ?? [])[0] as any;
        expect(turn.displayOnly).toBe(true);
        expect(turn.compactionSummary).toBeUndefined();
        expect((after?.metadata as any)?.compaction?.summary).toBeUndefined();
    });

    it('ignores a whitespace-only summary', async () => {
        await store.addProcess({
            id: 'proc-blank-summary',
            type: 'chat',
            status: 'completed',
            startTime: new Date(),
            promptPreview: 'hello',
            sdkSessionId: 'sdk-blank-summary',
            metadata: { type: 'chat', provider: 'copilot', workspaceId: 'ws-test' },
        });

        mockCompactSession.mockResolvedValue({
            success: true,
            tokensRemoved: 10,
            messagesRemoved: 1,
            summaryContent: '   \n  ',
        });

        const res = await request(baseUrl, '/api/processes/proc-blank-summary/compact', {
            method: 'POST',
            body: '{}',
        });

        expect(res.status).toBe(200);
        const after = store.processes.get('proc-blank-summary');
        const turn = (after?.conversationTurns ?? [])[0] as any;
        expect(turn.compactionSummary).toBeUndefined();
        expect((after?.metadata as any)?.compaction?.summary).toBeUndefined();
    });

    it('does not append a result turn when compaction fails', async () => {
        await store.addProcess({
            id: 'proc-fail-noturn',
            type: 'chat',
            status: 'completed',
            startTime: new Date(),
            promptPreview: 'hello',
            sdkSessionId: 'sdk-fail-noturn',
            metadata: { type: 'chat', provider: 'copilot', workspaceId: 'ws-test' },
        });

        mockCompactSession.mockRejectedValue(new Error('rpc.history.compact unavailable'));

        const res = await request(baseUrl, '/api/processes/proc-fail-noturn/compact', {
            method: 'POST',
            body: '{}',
        });

        expect(res.status).toBe(500);
        // The transcript is left untouched on failure — only the toast + failed
        // compaction metadata signal the error.
        const after = store.processes.get('proc-fail-noturn');
        expect(after?.conversationTurns ?? []).toHaveLength(0);
    });

    it('forwards a non-empty customInstructions body to compactSession', async () => {
        await store.addProcess({
            id: 'proc-instr',
            type: 'chat',
            status: 'completed',
            startTime: new Date(),
            promptPreview: 'hello',
            sdkSessionId: 'sdk-456',
            metadata: { type: 'chat', provider: 'copilot', workspaceId: 'ws-test' },
        });

        mockCompactSession.mockResolvedValue({ success: true, tokensRemoved: 0, messagesRemoved: 0 });

        const res = await request(baseUrl, '/api/processes/proc-instr/compact', {
            method: 'POST',
            body: JSON.stringify({ customInstructions: 'focus on the auth refactor' }),
        });

        expect(res.status).toBe(200);
        expect(mockCompactSession).toHaveBeenCalledWith('sdk-456', 'focus on the auth refactor');
        // Custom instructions are recorded on the compaction metadata so the SPA
        // can show enough text to make the `/compact` action recognizable (AC-02).
        const after = store.processes.get('proc-instr');
        expect((after?.metadata as any)?.compaction).toMatchObject({
            state: 'completed',
            customInstructions: 'focus on the auth refactor',
        });
    });

    it('omits a blank (whitespace-only) customInstructions', async () => {
        await store.addProcess({
            id: 'proc-blank',
            type: 'chat',
            status: 'completed',
            startTime: new Date(),
            promptPreview: 'hello',
            sdkSessionId: 'sdk-789',
            metadata: { type: 'chat', provider: 'copilot', workspaceId: 'ws-test' },
        });

        mockCompactSession.mockResolvedValue({ success: true, tokensRemoved: 0, messagesRemoved: 0 });

        await request(baseUrl, '/api/processes/proc-blank/compact', {
            method: 'POST',
            body: JSON.stringify({ customInstructions: '   ' }),
        });

        expect(mockCompactSession).toHaveBeenCalledWith('sdk-789', undefined);
    });

    it('returns 422 when the provider does not support compaction', async () => {
        await store.addProcess({
            id: 'proc-claude',
            type: 'chat',
            status: 'completed',
            startTime: new Date(),
            promptPreview: 'hello',
            sdkSessionId: 'sdk-claude',
            metadata: { type: 'chat', provider: 'claude', workspaceId: 'ws-test' },
        });

        mockCompactSession.mockRejectedValue(new CompactUnsupportedError('claude'));

        const res = await request(baseUrl, '/api/processes/proc-claude/compact', {
            method: 'POST',
            body: '{}',
        });

        expect(res.status).toBe(422);
        const data = res.json();
        expect(data.code).toBe('COMPACT_UNSUPPORTED');
        expect(data.error).toContain('claude');

        // Failure restores the prior terminal status and records the lifecycle as
        // failed so the UI stops showing the in-progress bubble (AC-01).
        const after = store.processes.get('proc-claude');
        expect(after?.status).toBe('completed');
        expect((after?.metadata as any)?.compaction).toMatchObject({
            state: 'failed',
            priorStatus: 'completed',
        });
        expect(typeof (after?.metadata as any)?.compaction?.error).toBe('string');
    });

    it('returns 500 when compaction fails for a generic reason', async () => {
        await store.addProcess({
            id: 'proc-boom',
            type: 'chat',
            status: 'completed',
            startTime: new Date(),
            promptPreview: 'hello',
            sdkSessionId: 'sdk-boom',
            metadata: { type: 'chat', provider: 'copilot', workspaceId: 'ws-test' },
        });

        mockCompactSession.mockRejectedValue(new Error('rpc.history.compact unavailable'));

        const res = await request(baseUrl, '/api/processes/proc-boom/compact', {
            method: 'POST',
            body: '{}',
        });

        expect(res.status).toBe(500);
        expect(res.json().error).toContain('compact SDK session');

        // A generic failure also restores the prior terminal status and records
        // the captured error message on the compaction lifecycle (AC-01).
        const after = store.processes.get('proc-boom');
        expect(after?.status).toBe('completed');
        expect((after?.metadata as any)?.compaction).toMatchObject({
            state: 'failed',
            priorStatus: 'completed',
            error: 'rpc.history.compact unavailable',
        });
    });

    // ── Post-compaction context usage IS refreshed ──
    // Without this the meter stays frozen at the pre-compaction number until the
    // next turn ends, contradicting the "freed ~N tokens" result turn the route
    // appends in the same breath.

    /** Seed a compactable process carrying a full pre-compaction breakdown. */
    async function addUsageProcess(id: string, usage: Record<string, number> = {}) {
        await store.addProcess({
            id,
            type: 'chat',
            status: 'completed',
            startTime: new Date(),
            promptPreview: 'hello',
            sdkSessionId: `sdk-${id}`,
            metadata: { type: 'chat', provider: 'copilot', workspaceId: 'ws-test' },
            tokenLimit: 200_000,
            currentTokens: 120_000,
            systemTokens: 12_000,
            toolDefinitionsTokens: 24_000,
            conversationTokens: 84_000,
            ...usage,
        } as any);
    }

    it('persists a provider-supplied usage snapshot verbatim', async () => {
        await addUsageProcess('proc-usage-snapshot');
        mockCompactSession.mockResolvedValue({
            success: true,
            tokensRemoved: 20_603,
            messagesRemoved: 7,
            contextUsage: {
                tokenLimit: 200_000,
                currentTokens: 99_397,
                systemTokens: 12_500,
                toolDefinitionsTokens: 24_100,
                conversationTokens: 62_797,
            },
        });

        const res = await request(baseUrl, '/api/processes/proc-usage-snapshot/compact', {
            method: 'POST',
            body: '{}',
        });
        expect(res.status).toBe(200);

        const after = store.processes.get('proc-usage-snapshot') as any;
        expect(after.tokenLimit).toBe(200_000);
        expect(after.currentTokens).toBe(99_397);
        expect(after.systemTokens).toBe(12_500);
        expect(after.toolDefinitionsTokens).toBe(24_100);
        expect(after.conversationTokens).toBe(62_797);
        // The compaction metadata is written by the same update, not clobbered.
        expect(after.metadata.compaction).toMatchObject({ state: 'completed', tokensRemoved: 20_603 });
    });

    it('applies the subtraction rule to the total and the conversation segment only', async () => {
        await addUsageProcess('proc-usage-derived');
        // No snapshot: compaction summarizes conversation history and leaves the
        // system prompt and tool definitions alone, so the whole reduction is
        // charged to the conversation segment.
        mockCompactSession.mockResolvedValue({ success: true, tokensRemoved: 20_603, messagesRemoved: 7 });

        const res = await request(baseUrl, '/api/processes/proc-usage-derived/compact', {
            method: 'POST',
            body: '{}',
        });
        expect(res.status).toBe(200);

        const after = store.processes.get('proc-usage-derived') as any;
        expect(after.currentTokens).toBe(120_000 - 20_603);
        expect(after.conversationTokens).toBe(84_000 - 20_603);
        expect(after.systemTokens).toBe(12_000);
        expect(after.toolDefinitionsTokens).toBe(24_000);
        expect(after.tokenLimit).toBe(200_000);
    });

    it('derives the fields a partial snapshot omits (codex: total only)', async () => {
        await addUsageProcess('proc-usage-partial');
        mockCompactSession.mockResolvedValue({
            success: true,
            tokensRemoved: 20_603,
            messagesRemoved: 0,
            contextUsage: { currentTokens: 99_000 },
        });

        const res = await request(baseUrl, '/api/processes/proc-usage-partial/compact', {
            method: 'POST',
            body: '{}',
        });
        expect(res.status).toBe(200);

        const after = store.processes.get('proc-usage-partial') as any;
        // Snapshot wins for the total; the conversation segment is subtracted.
        expect(after.currentTokens).toBe(99_000);
        expect(after.conversationTokens).toBe(84_000 - 20_603);
        expect(after.systemTokens).toBe(12_000);
    });

    it('clamps the subtraction at 0 rather than writing a negative usage', async () => {
        await addUsageProcess('proc-usage-clamp', { currentTokens: 5_000, conversationTokens: 1_000 });
        mockCompactSession.mockResolvedValue({ success: true, tokensRemoved: 20_603, messagesRemoved: 7 });

        const res = await request(baseUrl, '/api/processes/proc-usage-clamp/compact', {
            method: 'POST',
            body: '{}',
        });
        expect(res.status).toBe(200);

        const after = store.processes.get('proc-usage-clamp') as any;
        expect(after.currentTokens).toBe(0);
        expect(after.conversationTokens).toBe(0);
    });

    it('writes no usage when the compaction was a no-op or failed', async () => {
        // success: false — compaction is supported but did nothing.
        await addUsageProcess('proc-usage-noop');
        mockCompactSession.mockResolvedValue({ success: false, tokensRemoved: 0, messagesRemoved: 0 });
        expect((await request(baseUrl, '/api/processes/proc-usage-noop/compact', { method: 'POST', body: '{}' })).status).toBe(200);
        expect((store.processes.get('proc-usage-noop') as any).currentTokens).toBe(120_000);

        // success: true but nothing freed and no snapshot — no usage row either.
        await addUsageProcess('proc-usage-zero');
        mockCompactSession.mockResolvedValue({ success: true, tokensRemoved: 0, messagesRemoved: 0 });
        expect((await request(baseUrl, '/api/processes/proc-usage-zero/compact', { method: 'POST', body: '{}' })).status).toBe(200);
        const zero = store.processes.get('proc-usage-zero') as any;
        expect(zero.currentTokens).toBe(120_000);
        expect(zero.conversationTokens).toBe(84_000);
        // The lifecycle metadata is still recorded.
        expect(zero.metadata.compaction.state).toBe('completed');
    });

    it('writes no usage when there is no snapshot and no prior total to subtract from', async () => {
        await store.addProcess({
            id: 'proc-usage-unknown',
            type: 'chat',
            status: 'completed',
            startTime: new Date(),
            promptPreview: 'hello',
            sdkSessionId: 'sdk-usage-unknown',
            metadata: { type: 'chat', provider: 'copilot', workspaceId: 'ws-test' },
        } as any);
        mockCompactSession.mockResolvedValue({ success: true, tokensRemoved: 20_603, messagesRemoved: 7 });

        const res = await request(baseUrl, '/api/processes/proc-usage-unknown/compact', {
            method: 'POST',
            body: '{}',
        });
        expect(res.status).toBe(200);

        const after = store.processes.get('proc-usage-unknown') as any;
        expect(after.currentTokens).toBeUndefined();
        expect(after.conversationTokens).toBeUndefined();
    });

    it('emits a session-only token-usage event before restoring the terminal status', async () => {
        await addUsageProcess('proc-usage-event');
        mockCompactSession.mockResolvedValue({
            success: true,
            tokensRemoved: 20_603,
            messagesRemoved: 7,
            contextUsage: { currentTokens: 99_397, conversationTokens: 63_397 },
        });
        (store.emitProcessEvent as any).mockClear();

        const res = await request(baseUrl, '/api/processes/proc-usage-event/compact', {
            method: 'POST',
            body: '{}',
        });
        expect(res.status).toBe(200);

        const usageEvents = (store.emitProcessEvent as any).mock.calls
            .filter((c: any[]) => c[1]?.type === 'token-usage')
            .map((c: any[]) => c[1]);
        expect(usageEvents).toHaveLength(1);
        // Session fields only: a turnIndex or tokenUsage here would let a
        // conversation-level number get mis-attributed to a turn. Only the
        // fields that actually changed travel — the untouched segments are
        // already correct in the client's state.
        expect(usageEvents[0]).toEqual({
            type: 'token-usage',
            sessionCurrentTokens: 99_397,
            sessionConversationTokens: 63_397,
        });
    });

    it('emits no token-usage event when no usage was resolved', async () => {
        await addUsageProcess('proc-usage-no-event');
        mockCompactSession.mockResolvedValue({ success: false, tokensRemoved: 0, messagesRemoved: 0 });
        (store.emitProcessEvent as any).mockClear();

        const res = await request(baseUrl, '/api/processes/proc-usage-no-event/compact', {
            method: 'POST',
            body: '{}',
        });
        expect(res.status).toBe(200);

        const emitted = (store.emitProcessEvent as any).mock.calls.map((c: any[]) => c[1]?.type);
        expect(emitted).not.toContain('token-usage');
    });

    it('does not mutate process state when the idle guard rejects (409)', async () => {
        await store.addProcess({
            id: 'proc-busy',
            type: 'chat',
            status: 'running',
            startTime: new Date(),
            promptPreview: 'busy',
            sdkSessionId: 'sdk-busy',
            metadata: { type: 'chat', provider: 'copilot', workspaceId: 'ws-test' },
        });

        const res = await request(baseUrl, '/api/processes/proc-busy/compact', {
            method: 'POST',
            body: '{}',
        });

        expect(res.status).toBe(409);
        // The guard runs before any state mutation: no compaction metadata is
        // written and the status is untouched.
        const after = store.processes.get('proc-busy');
        expect(after?.status).toBe('running');
        expect((after?.metadata as any)?.compaction).toBeUndefined();
        expect(mockCompactSession).not.toHaveBeenCalled();
    });
});

describe('queued compact REST lifecycle', () => {
    it('deduplicates, exposes persisted queued state, scopes Cancel and preserves the active user turn', async () => {
        const { TaskQueueManager } = await import('@plusplusoneplusplus/forge');
        const queue = new TaskQueueManager({ keepHistory: true });
        const store = createMockProcessStore();
        const process = { id: 'conversation', type: 'chat', status: 'running' as const, startTime: new Date(),
            sdkSessionId: 'latest-session', promptPreview: 'active', workingDirectory: globalThis.process.cwd(),
            metadata: { type: 'chat', workspaceId: 'ws-a', provider: 'copilot' } };
        await store.addProcess(process as any);
        queue.enqueue({ id: 'active', processId: process.id, type: 'chat', priority: 'normal', payload: {}, config: {} });
        queue.markStarted('active');
        const bridge = {
            enqueue: async (input: any) => queue.enqueue(input),
            getTask: (id: string) => queue.getTask(id),
            findTaskByProcessId: (id: string) => queue.getAll().find(task => task.processId === id && ['queued', 'running'].includes(task.status)),
            cancelQueuedTask: (id: string) => queue.getTask(id)?.status === 'queued' && queue.cancelTask(id),
        };
        const routes: Route[] = [];
        {
            const readCtx: Parameters<typeof registerApiProcessRoutes>[0] = { routes, store, bridge: bridge as any, dataDir: '', gitOpsStore: {} as any };
            registerApiProcessRoutes(readCtx);
            registerChatReadTestRoutes(readCtx.routes, chatReadDepsOf(readCtx as any));
        }
        registerChatSettingsTestRoutes(routes, ({ routes, store, bridge: bridge as any, dataDir: '', gitOpsStore: {} as any }) as any);
        const server = http.createServer(createRouter({ routes }));
        await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
        const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
        try {
            const first = await request(base, '/api/processes/conversation/compact?workspace=ws-a', {
                method: 'POST', body: JSON.stringify({ customInstructions: 'original instructions' }),
            });
            expect(first.status).toBe(200);
            expect(first.json()).toMatchObject({ state: 'queued' });
            const repeated = await request(base, '/api/processes/conversation/compact?workspace=ws-a', {
                method: 'POST', body: JSON.stringify({ customInstructions: 'replacement' }),
            });
            expect(repeated.json().taskId).toBe(first.json().taskId);
            const detail = await request(base, '/api/processes/conversation?workspace=ws-a');
            expect(detail.json().process.metadata.compaction).toMatchObject({ state: 'queued', customInstructions: 'original instructions' });
            const later = await request(base, '/api/processes/conversation/pending-messages?workspace=ws-a', {
                method: 'POST', body: JSON.stringify({ content: 'later message' }),
            });
            expect(later.status).toBe(201);
            expect(queue.peek()).toBeUndefined();
            expect((await request(base, '/api/processes/missing/compact', { method: 'DELETE' })).status).toBe(404);
            expect(queue.getTask('active')!.status).toBe('running');
            expect((await request(base, '/api/processes/conversation/compact?workspace=ws-a', { method: 'DELETE' })).json()).toEqual({ cancelled: true });
            expect(queue.getTask('active')!.status).toBe('running');
            expect((await store.getProcess(process.id))!.metadata!.compaction!.state).toBe('cancelled');
            queue.markCompleted('active');
            expect(queue.peek()!.payload.prompt).toBe('later message');
            expect(queue.getQueued().filter(task => task.payload.kind === 'compact')).toHaveLength(0);
        } finally {
            await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
        }
    });
});
