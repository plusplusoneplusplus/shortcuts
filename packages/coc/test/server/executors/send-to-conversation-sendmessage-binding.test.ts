/**
 * Integration test for the send_to_conversation post-mode delivery binding.
 *
 * Proves the tool is functional end-to-end against the *real* follow-up delivery
 * machinery that `POST /api/processes/:id/message` uses:
 * `createSendToConversationTool` wired to a `sendMessage` callback that resolves
 * the target process and runs `ProcessMessageDeliveryService.deliver` against a
 * real ProcessStore. Calling the handler with `{ processId, content }` posts the
 * message into that existing conversation and returns the appended user-turn
 * index.
 *
 * Uses the production `createSendMessageCapability` binding that
 * `registerAllRoutes` publishes.
 */

import { describe, it, expect, vi } from 'vitest';

import { createMockProcessStore } from '../../helpers/mock-process-store';
import { createSendToConversationTool } from '../../../src/server/llm-tools/send-to-conversation-tool';
import { createSendMessageCapability } from '../../../src/server/processes/send-message-capability';
import { chatImageId } from '../../../src/server/processes/chat-image-ids';
import * as fs from 'fs';
import { turnFromProto, turnToProto } from '@plusplusoneplusplus/coc-api';

const WS_ID = 'ws-post';

/** A minimal queue bridge exposing only what `deliver()` touches. */
function makeBridge(overrides: Record<string, unknown> = {}) {
    return {
        enqueue: vi.fn(async () => 'task-1'),
        findTaskByProcessId: vi.fn(() => undefined),
        steerProcess: vi.fn(async () => true),
        ...overrides,
    };
}

function setup(bridgeOverrides: Record<string, unknown> = {}, parentProcessId?: string) {
    const store = createMockProcessStore();
    const bridge = makeBridge(bridgeOverrides);
    const sendMessage = createSendMessageCapability(store as any, bridge as any);
    // enqueueChat is required by the tool factory but must never run in post mode.
    const enqueueChat = vi.fn(async () => {
        throw new Error('enqueueChat must not be called in post mode');
    });
    const { tool } = createSendToConversationTool({
        runtime: { serverIdentity: 'owning-installation' },
        store: store as any,
        workspaceId: WS_ID,
        enqueueChat,
        sendMessage,
        ...(parentProcessId ? { parentProcessId } : {}),
    });
    return { store, bridge, tool, enqueueChat };
}

describe('send_to_conversation post-mode delivery binding (real ProcessMessageDeliveryService path)', () => {
    it('posts content into an existing conversation and returns the appended turnIndex', async () => {
        const { store, bridge, tool, enqueueChat } = setup();
        // Terminal status → deliver enqueues a fresh turn (turnIndex 0).
        await store.addProcess({
            id: 'queue_target',
            status: 'completed',
            metadata: { type: 'chat', workspaceId: WS_ID },
            conversationTurns: [],
        } as any);

        const result = await tool.handler({ processId: 'queue_target', content: 'follow up please' }) as any;

        expect(result.error).toBeUndefined();
        expect(result.processId).toBe('queue_target');
        expect(result.openLink).toBe(`#chat-references/owning-installation/${WS_ID}/queue_target`);
        expect(result.turnIndex).toBe(0);

        // The message was delivered through the real enqueue path...
        expect(bridge.enqueue).toHaveBeenCalledTimes(1);
        expect(enqueueChat).not.toHaveBeenCalled();
        // ...and the user turn is persisted in the conversation.
        const proc = await store.getProcess('queue_target') as any;
        expect(proc.conversationTurns).toHaveLength(1);
        expect(proc.conversationTurns[0].role).toBe('user');
        expect(proc.conversationTurns[0].content).toMatch(/follow up please$/);
    });

    it('delivers images named by id as the posted turn\'s own uploads', async () => {
        const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUg==';
        const { store, bridge, tool } = setup({}, 'parent-chat');
        await store.addProcess({ id: 'parent-chat', status: 'running', metadata: { type: 'chat', workspaceId: WS_ID, orchestrator: true },
            conversationTurns: [{ role: 'user', content: 'see this', images: [PNG], timeline: [] }] } as any);
        await store.addProcess({ id: 'queue_target', status: 'completed', metadata: { type: 'chat', workspaceId: WS_ID }, conversationTurns: [] } as any);

        const result = await tool.handler({ processId: 'queue_target', content: 'fix this', attachments: [chatImageId(PNG)] }) as any;

        expect(result.error).toBeUndefined();
        const proc = await store.getProcess('queue_target') as any;
        expect(proc.conversationTurns[0].images).toEqual([PNG]);
        const received = turnFromProto(turnToProto(JSON.parse(JSON.stringify(proc.conversationTurns[0]))));
        expect(received).toMatchObject({
            images: [PNG], turnSource: { source: 'chat', chatId: 'parent-chat', role: 'orchestrator' },
        });
        const payload = (bridge.enqueue.mock.calls[0] as any[])[0].payload;
        expect(payload.attachments).toEqual([expect.objectContaining({ type: 'file', path: expect.stringMatching(/coc-attach-.*img_[0-9a-f]{10}\.png$/) })]);
        expect(fs.existsSync(payload.attachments[0].path)).toBe(true);
        fs.rmSync(payload.imageTempDir, { recursive: true, force: true });
    });

    it('stores only the text of a message from another chat, never the mode notice', async () => {
        const store = createMockProcessStore();
        const sendMessage = createSendMessageCapability(store as any, makeBridge() as any);
        await store.addProcess({
            id: 'queue_thread', status: 'completed',
            metadata: { type: 'chat', workspaceId: WS_ID, mode: 'ask' },
            conversationTurns: [{ role: 'user', content: 'Look into it', timestamp: new Date(), turnIndex: 0, timeline: [] }],
        } as any);
        const relayFrom = { source: 'chat' as const, chatId: 'queue_orch', role: 'orchestrator' as const };
        await sendMessage({ processId: 'queue_thread', content: 'Now fix it.', mode: 'autopilot', relayFrom } as any);
        const proc = await store.getProcess('queue_thread') as any;
        const turn = proc.conversationTurns.at(-1);
        expect(turn).toMatchObject({ role: 'user', content: 'Now fix it.', turnSource: relayFrom });
    });

    it('resolves a queue_-prefixed processId stored under its bare task id', async () => {
        const { store, tool } = setup();
        await store.addProcess({
            id: 'bare-uuid',
            status: 'completed',
            metadata: { type: 'chat', workspaceId: WS_ID },
            conversationTurns: [],
        } as any);

        const result = await tool.handler({ processId: 'queue_bare-uuid', content: 'hi' }) as any;

        expect(result.error).toBeUndefined();
        expect(result.turnIndex).toBe(0);
        expect(result.openLink).toBe(`#chat-references/owning-installation/${WS_ID}/bare-uuid`);
    });

    it('applies post-mode effortTier using the existing conversation provider without changing provider metadata', async () => {
        const { store, bridge, tool } = setup();
        await store.addProcess({
            id: 'queue_target',
            status: 'completed',
            metadata: { type: 'chat', workspaceId: WS_ID, provider: 'claude' },
            conversationTurns: [],
        } as any);

        const result = await tool.handler({
            processId: 'queue_target',
            content: 'follow up with tier',
            provider: 'codex',
            effortTier: 'medium',
        }) as any;

        expect(result.error).toBeUndefined();
        expect(bridge.enqueue).toHaveBeenCalledTimes(1);
        const enqueued = (bridge.enqueue as any).mock.calls[0][0];
        expect(enqueued.payload.provider).toBeUndefined();
        expect(enqueued.payload.model).toBe('opus');
        expect(enqueued.payload.reasoningEffort).toBe('medium');
        expect(enqueued.config.reasoningEffort).toBe('medium');
        const proc = await store.getProcess('queue_target') as any;
        expect(proc.metadata.provider).toBe('claude');
    });

    it("maps deliveryMode 'steer' onto immediate delivery (steers a running process)", async () => {
        const bridge = {
            enqueue: vi.fn(async () => 'task-x'),
            findTaskByProcessId: vi.fn(() => ({ status: 'running' })),
            steerProcess: vi.fn(async () => true),
        };
        const store = createMockProcessStore();
        const sendMessage = createSendMessageCapability(store as any, bridge as any);
        const { tool } = createSendToConversationTool({
        runtime: { serverIdentity: 'owning-installation' },
            store: store as any,
            workspaceId: WS_ID,
            enqueueChat: vi.fn(async () => 'unused') as any,
            sendMessage,
        });
        await store.addProcess({
            id: 'queue_run',
            status: 'running',
            metadata: { type: 'chat', workspaceId: WS_ID },
            conversationTurns: [],
        } as any);

        const result = await tool.handler({ processId: 'queue_run', content: 'steer me', deliveryMode: 'steer' }) as any;

        expect(result.error).toBeUndefined();
        expect(result.turnIndex).toBe(0);
        // Steered, not enqueued.
        // The delivery service mints a steering id so the executor can record
        // the rendering boundary for this steer.
        expect(bridge.steerProcess).toHaveBeenCalledWith('queue_run', 'steer me', expect.any(String));
        expect(bridge.enqueue).not.toHaveBeenCalled();
        expect(result.delivery).toBe('steered');
        // An open target chat sees the steered message live.
        const events = (store.emitProcessEvent as any).mock.calls.map((call: any[]) => call[1].type);
        expect(events).toEqual(expect.arrayContaining(['message-queued', 'message-steering']));
    });

    it('queues the steer when the provider cannot steer (OpenCode, ACP) and reports it as queued', async () => {
        const bridge = {
            enqueue: vi.fn(async () => 'task-x'),
            findTaskByProcessId: vi.fn(() => ({ status: 'running' })),
            steerProcess: vi.fn(async () => false),
        };
        const store = createMockProcessStore();
        const sendMessage = createSendMessageCapability(store as any, bridge as any);
        const { tool } = createSendToConversationTool({
            runtime: { serverIdentity: 'owning-installation' },
            store: store as any,
            workspaceId: WS_ID,
            enqueueChat: vi.fn(async () => 'unused') as any,
            sendMessage,
        });
        await store.addProcess({
            id: 'queue_codex',
            status: 'running',
            metadata: { type: 'chat', workspaceId: WS_ID },
            conversationTurns: [],
        } as any);

        const result = await tool.handler({ processId: 'queue_codex', content: 'later please', deliveryMode: 'steer' }) as any;

        expect(result.error).toBeUndefined();
        expect(result.delivery).toBe('queued');
        const proc = await store.getProcess('queue_codex') as any;
        expect(proc.pendingMessages).toHaveLength(1);
        expect(proc.pendingMessages[0].content).toBe('later please');
        const events = (store.emitProcessEvent as any).mock.calls.map((call: any[]) => call[1].type);
        expect(events).toContain('pending-message-added');
    });

    it('returns an error when the target conversation does not exist', async () => {
        const { tool } = setup();

        const result = await tool.handler({ processId: 'missing', content: 'x' }) as any;

        expect(result.processId).toBeUndefined();
        expect(result.error).toMatch(/not found/i);
    });

    describe('mode', () => {
        async function addChat(store: any, mode: string) {
            await store.addProcess({
                id: 'queue_target',
                status: 'completed',
                metadata: { type: 'chat', workspaceId: WS_ID, mode },
                conversationTurns: [],
            } as any);
        }

        it('keeps the conversation mode when mode is omitted (regression: autopilot was switched to ask)', async () => {
            const { store, bridge, tool } = setup();
            await addChat(store, 'autopilot');

            const result = await tool.handler({ processId: 'queue_target', content: 'keep going' }) as any;

            expect(result.error).toBeUndefined();
            expect((bridge.enqueue as any).mock.calls[0][0].payload.mode).toBe('autopilot');
            const proc = await store.getProcess('queue_target') as any;
            expect(proc.conversationTurns[0].mode).toBe('autopilot');
            expect(proc.conversationTurns[0].content).toBe('keep going');
        });

        it('buffers an omitted mode as the conversation mode while the chat is running', async () => {
            const { store, tool } = setup();
            await store.addProcess({
                id: 'queue_target',
                status: 'running',
                metadata: { type: 'chat', workspaceId: WS_ID, mode: 'autopilot' },
                conversationTurns: [],
            } as any);

            const result = await tool.handler({ processId: 'queue_target', content: 'next' }) as any;

            expect(result.error).toBeUndefined();
            const proc = await store.getProcess('queue_target') as any;
            expect(proc.pendingMessages[0].mode).toBe('autopilot');
        });

        it('switches the conversation mode when mode is explicit', async () => {
            const { store, bridge, tool } = setup();
            await addChat(store, 'autopilot');

            const result = await tool.handler({ processId: 'queue_target', content: 'just look', mode: 'ask' }) as any;

            expect(result.error).toBeUndefined();
            expect((bridge.enqueue as any).mock.calls[0][0].payload.mode).toBe('ask');
        });

        it.each(['running', 'queued'])('buffers an explicit mode behind a %s turn without steering', async status => {
            const { store, bridge, tool } = setup({ findTaskByProcessId: vi.fn(() => ({ status })) });
            await store.addProcess({
                id: 'queue_target', status,
                metadata: { type: 'chat', workspaceId: WS_ID, mode: 'ask' },
                conversationTurns: [],
            } as any);

            const result = await tool.handler({ processId: 'queue_target', content: 'implement', mode: 'autopilot', deliveryMode: 'steer' }) as any;

            expect(result).toMatchObject({ delivery: 'queued' });
            expect(bridge.steerProcess).not.toHaveBeenCalled();
            expect((await store.getProcess('queue_target') as any).pendingMessages).toMatchObject([{ content: 'implement', mode: 'autopilot' }]);
        });

        it.each([
            [{ mode: 'ralph' }, 'Ralph'],
            [{ mode: 'ask', ralph: { sessionId: 'session', phase: 'grilling' } }, 'Ralph'],
            [{ mode: 'ask', orchestrator: true }, 'read-only'],
        ])('rejects unsupported mode transitions before sending', async (metadata, reason) => {
            const { store, bridge, tool } = setup();
            await store.addProcess({
                id: 'queue_target', status: 'completed',
                metadata: { type: 'chat', workspaceId: WS_ID, ...metadata }, conversationTurns: [],
            } as any);

            const result = await tool.handler({ processId: 'queue_target', content: 'implement', mode: 'autopilot' }) as any;

            expect(result.error).toContain(reason);
            expect(bridge.enqueue).not.toHaveBeenCalled();
            expect(bridge.steerProcess).not.toHaveBeenCalled();
        });

        it('does not elevate a conversation with an enforced read-only payload', async () => {
            const { store, bridge, tool } = setup();
            await store.addProcess({
                id: 'queue_target', status: 'completed', payload: { readonly: true },
                metadata: { type: 'chat', workspaceId: WS_ID, mode: 'ask' }, conversationTurns: [],
            } as any);
            const result = await tool.handler({ processId: 'queue_target', content: 'implement', mode: 'autopilot' }) as any;
            expect(result.error).toContain('read-only');
            expect(bridge.enqueue).not.toHaveBeenCalled();
        });

    });
});
