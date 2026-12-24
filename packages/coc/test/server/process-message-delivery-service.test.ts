/**
 * Unit coverage for the extracted follow-up delivery state machine:
 *  - normalizeFollowUpInput: mode / deliveryMode / skills / model / effort behavior.
 *  - deliver: every branch (steered, steering-failed buffer, running/queued buffer,
 *    non-terminal buffer, terminal enqueue, cancelled strict resume, direct execute),
 *    plus enqueue-failure rollback and injected time/ID providers.
 *
 * These run against in-memory fakes — no HTTP stack — so the decision tree can be
 * asserted directly. End-to-end route coverage lives in follow-up-api.test.ts.
 */

import { describe, it, expect, vi, afterEach } from 'vitest';
import { backgroundTasksRegistry } from '../../src/server/streaming/background-tasks-registry';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { AIProcess, ConversationTurn, PendingMessage } from '@plusplusoneplusplus/forge';
import {
    ProcessMessageDeliveryService,
    normalizeFollowUpInput,
    isIdleForProviderSwitch,
    FollowUpDeliveryError,
    ProviderSwitchRequiresIdleError,
    type FollowUpMessageInput,
} from '../../src/server/processes/process-message-delivery-service';
import { ProcessOperationAdmission } from '../../src/server/processes/process-operation-admission';
import { pendingMessageTask } from '../../src/server/processes/queued-pending-message';
import { buildChatStyleBlock, buildChatStyleContext } from '../../src/server/executors/chat-style-prompt';
import type { QueueExecutorBridge } from '../../src/server/queue/queue-executor-bridge';

// ============================================================================
// Test doubles
// ============================================================================

interface FakeStore {
    turns: ConversationTurn[];
    pending: PendingMessage[];
    updates: Array<Record<string, unknown>>;
    appendConversationTurn: ReturnType<typeof vi.fn>;
    appendPendingMessage: ReturnType<typeof vi.fn>;
    updateProcess: ReturnType<typeof vi.fn>;
    getProcess: ReturnType<typeof vi.fn>;
    setCurrentProcess: (proc: AIProcess) => void;
}

function makeStore(initialTurns: ConversationTurn[] = []): FakeStore {
    let currentProcess: AIProcess | undefined;
    const store: FakeStore = {
        turns: [...initialTurns],
        pending: [],
        updates: [],
        appendConversationTurn: vi.fn(),
        appendPendingMessage: vi.fn(),
        updateProcess: vi.fn(),
        getProcess: vi.fn(async () => currentProcess),
        setCurrentProcess: (proc: AIProcess) => {
            currentProcess = proc;
        },
    };
    store.appendConversationTurn.mockImplementation(async (_id: string, makeTurn: (i: number) => ConversationTurn) => {
        const turn = makeTurn(store.turns.length);
        store.turns.push(turn);
        if (currentProcess) {
            currentProcess = {
                ...currentProcess,
                conversationTurns: [...store.turns],
                status: 'running',
            };
        }
        return { turn, allTurns: [...store.turns] };
    });
    store.appendPendingMessage.mockImplementation(async (_id: string, message: PendingMessage) => {
        store.pending.push(message);
        return [...store.pending];
    });
    store.updateProcess.mockImplementation(async (_id: string, updates: Record<string, unknown>) => {
        store.updates.push(updates);
        if (currentProcess) currentProcess = { ...currentProcess, ...updates } as AIProcess;
    });
    return store;
}

function makeProc(overrides: Partial<AIProcess> = {}): AIProcess {
    return {
        id: 'proc-1',
        type: 'clarification',
        promptPreview: 'p',
        fullPrompt: 'p',
        status: 'completed',
        startTime: new Date(),
        conversationTurns: [],
        ...overrides,
    } as AIProcess;
}

function makeInput(overrides: Partial<FollowUpMessageInput> = {}): FollowUpMessageInput {
    return {
        content: 'hello',
        displayContent: 'hello',
        deliveryMode: 'enqueue',
        pasteExternalized: false,
        ...overrides,
    };
}

function makeService(store: FakeStore, bridge: Partial<QueueExecutorBridge>, opts: { now?: () => Date; newId?: () => string } = {}) {
    return new ProcessMessageDeliveryService({
        store: store as never,
        bridge: bridge as QueueExecutorBridge,
        ...opts,
    });
}

// ============================================================================
// normalizeFollowUpInput
// ============================================================================

describe('normalizeFollowUpInput', () => {
    it('accepts only a restrictive demo marker, independent of prompt text', () => {
        expect(normalizeFollowUpInput({ browserDemo: { inputAllowed: false } }, 'copilot'))
            .toMatchObject({ ok: true, value: { browserDemo: { inputAllowed: false } } });
        const ordinary = normalizeFollowUpInput({ content: 'browserDemo inputAllowed=false' }, 'copilot');
        expect(ordinary.ok && ordinary.value.browserDemo).toBeUndefined();
    });
    it.each([null, false, [], {}, { inputAllowed: true }, { inputAllowed: false, extra: true }, 'false'])(
        'rejects malformed or granting demo marker %j', browserDemo => {
            expect(normalizeFollowUpInput({ browserDemo }, 'copilot')).toMatchObject({ ok: false, error: expect.stringContaining('Invalid browserDemo') });
        });
    describe('mode', () => {
        it('normalizes legacy plan to ask', () => {
            const r = normalizeFollowUpInput({ mode: 'plan' }, 'copilot');
            expect(r.ok && r.value.mode).toBe('ask');
        });
        it('drops ralph as a per-turn mode override', () => {
            const r = normalizeFollowUpInput({ mode: 'ralph' }, 'copilot');
            expect(r.ok && r.value.mode).toBeUndefined();
        });
        it('passes through autopilot', () => {
            const r = normalizeFollowUpInput({ mode: 'autopilot' }, 'copilot');
            expect(r.ok && r.value.mode).toBe('autopilot');
        });
        it('drops unknown mode values', () => {
            const r = normalizeFollowUpInput({ mode: 'nonsense' }, 'copilot');
            expect(r.ok && r.value.mode).toBeUndefined();
        });
    });

    describe('deliveryMode', () => {
        it('defaults to enqueue when absent', () => {
            const r = normalizeFollowUpInput({}, 'copilot');
            expect(r.ok && r.value.deliveryMode).toBe('enqueue');
        });
        it('accepts immediate', () => {
            const r = normalizeFollowUpInput({ deliveryMode: 'immediate' }, 'copilot');
            expect(r.ok && r.value.deliveryMode).toBe('immediate');
        });
        it('rejects an invalid deliveryMode', () => {
            const r = normalizeFollowUpInput({ deliveryMode: 'whenever' }, 'copilot');
            expect(r.ok).toBe(false);
            expect(!r.ok && r.error).toMatch(/Invalid deliveryMode/);
        });
    });

    describe('selectedSkillNames', () => {
        it('dedupes and drops empty entries', () => {
            const r = normalizeFollowUpInput({ skillNames: ['impl', 'impl', '  ', 'review'] }, 'copilot');
            expect(r.ok && r.value.selectedSkillNames).toEqual(['impl', 'review']);
        });
        it('is undefined when not provided', () => {
            const r = normalizeFollowUpInput({}, 'copilot');
            expect(r.ok && r.value.selectedSkillNames).toBeUndefined();
        });
        it('is an empty array when given an empty array', () => {
            const r = normalizeFollowUpInput({ skillNames: [] }, 'copilot');
            expect(r.ok && r.value.selectedSkillNames).toEqual([]);
        });
    });

    describe('model override', () => {
        it('keeps a valid model for the provider', () => {
            const r = normalizeFollowUpInput({ model: 'claude-sonnet-4-6' }, 'claude');
            expect(r.ok && r.value.model).toBe('claude-sonnet-4-6');
            expect(r.ok && r.value.modelCoerced).toBe(false);
        });
        it('coerces an invalid model and reports the requested value', () => {
            const r = normalizeFollowUpInput({ model: 'claude-opus' }, 'codex');
            expect(r.ok && r.value.model).toBeUndefined();
            expect(r.ok && r.value.modelCoerced).toBe(true);
            expect(r.ok && r.value.requestedModel).toBe('claude-opus');
        });
        it('ignores blank model strings', () => {
            const r = normalizeFollowUpInput({ model: '   ' }, 'copilot');
            expect(r.ok && r.value.model).toBeUndefined();
            expect(r.ok && r.value.modelCoerced).toBe(false);
        });
    });

    describe('reasoningEffort', () => {
        it('accepts a valid effort', () => {
            const r = normalizeFollowUpInput({ reasoningEffort: 'high' }, 'copilot');
            expect(r.ok && r.value.effort).toBe('high');
        });
        it('drops an unknown effort', () => {
            const r = normalizeFollowUpInput({ reasoningEffort: 'ultra' }, 'copilot');
            expect(r.ok && r.value.effort).toBeUndefined();
        });
    });

    describe('chatStyle', () => {
        it('treats an omitted style as default', () => {
            const r = normalizeFollowUpInput({}, 'copilot');
            expect(r.ok && r.value.chatStyle).toBe('default');
        });
        it('treats an explicit null as default', () => {
            const r = normalizeFollowUpInput({ chatStyle: null }, 'copilot');
            expect(r.ok && r.value.chatStyle).toBe('default');
        });
        it('keeps every stable value', () => {
            for (const style of ['default', 'human', 'direct', 'terse', 'structured']) {
                const r = normalizeFollowUpInput({ chatStyle: style }, 'copilot');
                expect(r.ok && r.value.chatStyle).toBe(style);
            }
        });
        it('rejects an unknown style instead of dropping it', () => {
            const r = normalizeFollowUpInput({ chatStyle: 'concise' }, 'copilot');
            expect(r.ok).toBe(false);
            expect(!r.ok && r.error).toContain('Invalid chatStyle');
        });
        it('falls back to the caller-supplied server default when the style is omitted', () => {
            const r = normalizeFollowUpInput({}, 'copilot', 'direct');
            expect(r.ok && r.value.chatStyle).toBe('direct');
        });
        it('falls back to the server default for an explicit null too', () => {
            const r = normalizeFollowUpInput({ chatStyle: null }, 'copilot', 'structured');
            expect(r.ok && r.value.chatStyle).toBe('structured');
        });
        it("lets an explicit 'default' beat the server default", () => {
            const r = normalizeFollowUpInput({ chatStyle: 'default' }, 'copilot', 'direct');
            expect(r.ok && r.value.chatStyle).toBe('default');
        });
    });

    describe('requested provider', () => {
        it('leaves the provider unset when the body omits it (pre-switching clients)', () => {
            const r = normalizeFollowUpInput({}, 'copilot');
            expect(r.ok && r.value.requestedProvider).toBeUndefined();
            expect(r.ok && r.value.isProviderSwitch).toBe(false);
        });
        it('treats an explicit null like an omitted provider', () => {
            const r = normalizeFollowUpInput({ provider: null }, 'copilot');
            expect(r.ok && r.value.requestedProvider).toBeUndefined();
            expect(r.ok && r.value.isProviderSwitch).toBe(false);
        });
        it('accepts every concrete provider', () => {
            for (const provider of ['copilot', 'codex', 'claude', 'freehand'] as const) {
                const r = normalizeFollowUpInput({ provider }, 'copilot');
                expect(r.ok && r.value.requestedProvider).toBe(provider);
            }
        });
        it('does not flag a switch when the requested provider is the active one', () => {
            const r = normalizeFollowUpInput({ provider: 'codex' }, 'codex');
            expect(r.ok && r.value.requestedProvider).toBe('codex');
            expect(r.ok && r.value.isProviderSwitch).toBe(false);
        });
        it('flags a switch when the requested provider differs', () => {
            const r = normalizeFollowUpInput({ provider: 'codex' }, 'copilot');
            expect(r.ok && r.value.isProviderSwitch).toBe(true);
        });
        it('rejects auto with INVALID_PROVIDER rather than resolving it', () => {
            const r = normalizeFollowUpInput({ provider: 'auto' }, 'copilot');
            expect(r.ok).toBe(false);
            expect(!r.ok && r.code).toBe('INVALID_PROVIDER');
        });
        it('rejects an unknown provider', () => {
            const r = normalizeFollowUpInput({ provider: 'gemini' }, 'copilot');
            expect(r.ok).toBe(false);
            expect(!r.ok && r.code).toBe('INVALID_PROVIDER');
        });
        it('validates the model against the requested provider, not the active one', () => {
            // Valid for the active provider, meaningless to the target: it must
            // be dropped rather than sent to the wrong provider.
            const r = normalizeFollowUpInput({ provider: 'codex', model: 'claude-sonnet-4-6' }, 'claude');
            expect(r.ok && r.value.model).toBeUndefined();
            expect(r.ok && r.value.modelCoerced).toBe(true);
            expect(r.ok && r.value.requestedModel).toBe('claude-sonnet-4-6');
        });
        it('keeps a model that is valid for the requested provider', () => {
            const r = normalizeFollowUpInput({ provider: 'claude', model: 'claude-sonnet-4-6' }, 'copilot');
            expect(r.ok && r.value.model).toBe('claude-sonnet-4-6');
            expect(r.ok && r.value.modelCoerced).toBe(false);
        });
    });

    describe('optimisticId', () => {
        it('keeps a string optimisticId', () => {
            const r = normalizeFollowUpInput({ optimisticId: 'opt-1' }, 'copilot');
            expect(r.ok && r.value.optimisticId).toBe('opt-1');
        });
        it('drops a non-string optimisticId', () => {
            const r = normalizeFollowUpInput({ optimisticId: 99 }, 'copilot');
            expect(r.ok && r.value.optimisticId).toBeUndefined();
        });
    });
});

// ============================================================================
// ProcessMessageDeliveryService.deliver
// ============================================================================

describe('ProcessMessageDeliveryService.deliver', () => {
    it('refuses a busy explicit mode change when no queue is available', async () => {
        const store = makeStore();
        const proc = makeProc({ status: 'running', metadata: { type: 'chat', mode: 'ask' } });
        const executeFollowUp = vi.fn();
        const service = makeService(store, { executeFollowUp });

        await expect(service.deliver(proc, makeInput({ mode: 'autopilot', modeBoundary: true, deliveryMode: 'immediate' })))
            .rejects.toThrow('Cannot safely queue a mode change');
        expect(executeFollowUp).not.toHaveBeenCalled();
        expect(store.appendConversationTurn).not.toHaveBeenCalled();
    });
    it('rejects a provider switch when the task becomes busy after the route snapshot', async () => {
        const store = makeStore();
        const current = makeProc({
            status: 'completed',
            metadata: { provider: 'copilot' },
        });
        store.setCurrentProcess(current);
        const bridge = {
            enqueue: vi.fn(),
            findTaskByProcessId: vi.fn().mockReturnValue({ id: 't1', type: 'chat', status: 'running' }),
            steerProcess: vi.fn(),
        };
        const service = makeService(store, bridge);

        await expect(service.deliver(
            makeProc({ status: 'completed', metadata: { provider: 'copilot' } }),
            makeInput({
                provider: 'codex',
                deliveryMode: 'immediate',
                metadataUpdate: { type: 'chat', chatStyle: 'direct' },
            }),
        )).rejects.toBeInstanceOf(ProviderSwitchRequiresIdleError);

        expect(bridge.steerProcess).not.toHaveBeenCalled();
        expect(bridge.enqueue).not.toHaveBeenCalled();
        expect(store.appendPendingMessage).not.toHaveBeenCalled();
        expect(store.appendConversationTurn).not.toHaveBeenCalled();
        expect(store.updateProcess).not.toHaveBeenCalled();
    });

    it('serializes delivery admission so a provider switch that loses the idle race is rejected', async () => {
        const store = makeStore();
        const current = makeProc({
            status: 'completed',
            metadata: { provider: 'copilot' },
        });
        store.setCurrentProcess(current);
        let taskStatus: string | undefined;
        let releaseEnqueue!: () => void;
        const enqueueBlocked = new Promise<void>(resolve => {
            releaseEnqueue = resolve;
        });
        const bridge = {
            enqueue: vi.fn(async () => {
                taskStatus = 'running';
                await enqueueBlocked;
                return 'task-id';
            }),
            findTaskByProcessId: vi.fn(() => taskStatus
                ? { id: 't1', type: 'chat' as const, status: taskStatus as 'running' }
                : undefined),
            steerProcess: vi.fn(),
        };
        const admission = new ProcessOperationAdmission();
        const service = new ProcessMessageDeliveryService({
            store: store as never,
            bridge: bridge as QueueExecutorBridge,
            admission,
        });

        const accepted = service.deliver(current, makeInput({ provider: 'copilot' }));
        await vi.waitFor(() => expect(bridge.enqueue).toHaveBeenCalledOnce());
        const rejected = service.deliver(current, makeInput({
            provider: 'codex',
            deliveryMode: 'immediate',
        }));

        releaseEnqueue();
        await expect(accepted).resolves.toMatchObject({ path: 'enqueued' });
        await expect(rejected).rejects.toBeInstanceOf(ProviderSwitchRequiresIdleError);
        expect(bridge.enqueue).toHaveBeenCalledOnce();
        expect(bridge.steerProcess).not.toHaveBeenCalled();
        expect(store.appendPendingMessage).not.toHaveBeenCalled();
        expect(store.appendConversationTurn).toHaveBeenCalledOnce();
    });

    it('rejects a contending provider switch even when the prior operation restores an idle state', async () => {
        const store = makeStore();
        const current = makeProc({
            status: 'completed',
            metadata: { provider: 'copilot' },
        });
        store.setCurrentProcess(current);
        const bridge = {
            enqueue: vi.fn(),
            findTaskByProcessId: vi.fn(),
            steerProcess: vi.fn(),
        };
        const admission = new ProcessOperationAdmission();
        const service = new ProcessMessageDeliveryService({
            store: store as never,
            bridge: bridge as unknown as QueueExecutorBridge,
            admission,
        });
        let releaseOperation!: () => void;
        let markAcquired!: () => void;
        const acquired = new Promise<void>(resolve => {
            markAcquired = resolve;
        });
        const blocker = admission.runExclusive(current.id, async () => {
            markAcquired();
            await new Promise<void>(resolve => {
                releaseOperation = resolve;
            });
        });
        await acquired;

        const rejected = service.deliver(current, makeInput({
            provider: 'codex',
            deliveryMode: 'immediate',
        }));
        const rejectedExpectation = expect(rejected).rejects.toBeInstanceOf(ProviderSwitchRequiresIdleError);
        releaseOperation();
        await blocker;

        await rejectedExpectation;
        expect(bridge.steerProcess).not.toHaveBeenCalled();
        expect(bridge.enqueue).not.toHaveBeenCalled();
        expect(store.appendPendingMessage).not.toHaveBeenCalled();
        expect(store.appendConversationTurn).not.toHaveBeenCalled();
        expect(store.updateProcess).not.toHaveBeenCalled();
    });

    describe('a follow-up that names a mode', () => {
        const runningBridge = () => ({
            enqueue: vi.fn().mockResolvedValue('task-2'),
            findTaskByProcessId: vi.fn().mockReturnValue({ id: 't1', type: 'chat', status: 'running' }),
            steerProcess: vi.fn().mockResolvedValue(true),
        });

        it('steers into the running turn when the mode is the chat\'s current mode', async () => {
            const store = makeStore();
            const bridge = runningBridge();
            const service = makeService(store, bridge);

            const result = await service.deliver(
                makeProc({ status: 'running', metadata: { type: 'chat', mode: 'autopilot' } }),
                makeInput({ mode: 'autopilot', modeBoundary: true, deliveryMode: 'immediate', optimisticId: 'opt-same' }),
            );

            expect(result.path).toBe('steered');
            expect(bridge.steerProcess).toHaveBeenCalledWith('proc-1', 'hello', 'opt-same');
            expect(store.appendPendingMessage).not.toHaveBeenCalled();
        });

        it('waits for its own turn when the mode differs from the chat\'s', async () => {
            const store = makeStore();
            const bridge = runningBridge();
            const service = makeService(store, bridge);

            const result = await service.deliver(
                makeProc({ status: 'running', metadata: { type: 'chat', mode: 'autopilot' } }),
                makeInput({ mode: 'ask', modeBoundary: true, deliveryMode: 'immediate' }),
            );

            expect(result.path).toBe('buffered');
            expect(bridge.steerProcess).not.toHaveBeenCalled();
            expect(store.appendPendingMessage).toHaveBeenCalledOnce();
        });
    });

    it('steers immediately when a running parent task accepts steering', async () => {
        const store = makeStore();
        const steerProcess = vi.fn().mockResolvedValue(true);
        const bridge = {
            enqueue: vi.fn(),
            findTaskByProcessId: vi.fn().mockReturnValue({ id: 't1', type: 'chat', status: 'running' }),
            steerProcess,
        };
        const service = makeService(store, bridge);

        const result = await service.deliver(makeProc({ status: 'running' }), makeInput({ deliveryMode: 'immediate', optimisticId: 'opt-1' }));

        expect(result.path).toBe('steered');
        expect(steerProcess).toHaveBeenCalledWith('proc-1', 'hello', 'opt-1');
        expect(bridge.enqueue).not.toHaveBeenCalled();
        expect(store.appendPendingMessage).not.toHaveBeenCalled();
        // A user turn is appended (not buffered), and both queued + steering events fire.
        expect(store.appendConversationTurn).toHaveBeenCalledOnce();
        expect(result.turnIndex).toBe(0);
        expect(result.events.map(e => e.kind)).toEqual(['message-queued', 'message-steering']);
        expect(store.turns[0]).toMatchObject({ optimisticId: 'opt-1', steered: true,
            timeline: [{ type: 'steering', steeringId: 'opt-1' }] });
    });

    it('steers attached images and text-file context into the running turn', async () => {
        const store = makeStore();
        const steerProcess = vi.fn().mockResolvedValue(true);
        const bridge = {
            enqueue: vi.fn(),
            findTaskByProcessId: vi.fn().mockReturnValue({ id: 't1', type: 'chat', status: 'running' }),
            steerProcess,
        };
        const service = makeService(store, bridge);
        const attachments = [{ type: 'file' as const, path: '/tmp/coc-attach-x/shot.png' }];

        const result = await service.deliver(makeProc({ status: 'running' }), makeInput({
            deliveryMode: 'immediate', optimisticId: 'opt-img', attachments,
            images: ['data:image/png;base64,AAAA'], contentWithContext: 'hello\n\n[notes.txt]',
        }));

        expect(result.path).toBe('steered');
        expect(steerProcess).toHaveBeenCalledWith('proc-1', 'hello\n\n[notes.txt]', 'opt-img', attachments);
        expect(store.turns[0]).toMatchObject({ steered: true, images: ['data:image/png;base64,AAAA'] });
    });

    it('buffers a message with images when the running turn refuses the steer', async () => {
        const store = makeStore();
        const bridge = {
            enqueue: vi.fn(),
            findTaskByProcessId: vi.fn().mockReturnValue({ id: 't1', type: 'chat', status: 'running' }),
            steerProcess: vi.fn().mockResolvedValue(false),
        };
        const service = makeService(store, bridge);
        const attachments = [{ type: 'file' as const, path: '/tmp/coc-attach-x/shot.png' }];

        const result = await service.deliver(makeProc({ status: 'running' }), makeInput({
            deliveryMode: 'immediate', attachments, images: ['data:image/png;base64,AAAA'],
        }));

        expect(result.path).toBe('buffered');
        expect(store.appendPendingMessage).toHaveBeenCalledWith('proc-1', expect.objectContaining({
            attachments, images: ['data:image/png;base64,AAAA'],
        }));
    });

    describe('while only background tasks keep the turn open (agent idle)', () => {
        const idleSnapshot = (agentIdle: boolean) => ({
            backgroundAgents: [], backgroundShells: [{ id: 's1', description: 'vitest run' }],
            backgroundTotalActive: 1, backgroundWaitingForDrain: true, agentIdle,
        });
        afterEach(() => backgroundTasksRegistry.clear('proc-1'));

        const runningBridge = (steerProcess = vi.fn().mockResolvedValue(true)) => ({
            enqueue: vi.fn(),
            findTaskByProcessId: vi.fn().mockReturnValue({ id: 't1', type: 'chat', status: 'running' }),
            steerProcess,
        });

        it('steers a plain queued message in at once instead of buffering it', async () => {
            backgroundTasksRegistry.record('proc-1', idleSnapshot(true));
            const store = makeStore();
            const bridge = runningBridge();
            const result = await makeService(store, bridge).deliver(makeProc({ status: 'running' }), makeInput({ deliveryMode: 'enqueue', optimisticId: 'opt-q' }));
            expect(result.path).toBe('steered');
            expect(bridge.steerProcess).toHaveBeenCalledWith('proc-1', 'hello', 'opt-q');
            expect(store.appendPendingMessage).not.toHaveBeenCalled();
            expect(store.turns[0]).toMatchObject({ steered: true });
        });

        it('still buffers a queued message while the agent is working', async () => {
            backgroundTasksRegistry.record('proc-1', idleSnapshot(false));
            const store = makeStore();
            const bridge = runningBridge();
            const result = await makeService(store, bridge).deliver(makeProc({ status: 'running' }), makeInput({ deliveryMode: 'enqueue' }));
            expect(result.path).toBe('buffered');
            expect(bridge.steerProcess).not.toHaveBeenCalled();
        });

        it('keeps queueing what a steer cannot carry (images, skills)', async () => {
            backgroundTasksRegistry.record('proc-1', idleSnapshot(true));
            for (const extra of [{ images: ['data:image/png;base64,AA=='] }, { selectedSkillNames: ['impl'] }]) {
                const store = makeStore();
                const bridge = runningBridge();
                const result = await makeService(store, bridge).deliver(makeProc({ status: 'running' }), makeInput({ deliveryMode: 'enqueue', ...extra }));
                expect(result.path).toBe('buffered');
                expect(bridge.steerProcess).not.toHaveBeenCalled();
            }
        });

        it('buffers when the turn refuses the steer (it started to settle)', async () => {
            backgroundTasksRegistry.record('proc-1', idleSnapshot(true));
            const store = makeStore();
            const bridge = runningBridge(vi.fn().mockResolvedValue(false));
            const result = await makeService(store, bridge).deliver(makeProc({ status: 'running' }), makeInput({ deliveryMode: 'enqueue' }));
            expect(result.path).toBe('buffered');
            expect(store.appendPendingMessage).toHaveBeenCalledOnce();
        });
    });

    it('assigns a durable correlation when the sender has no optimistic id and preserves a settled status', async () => {
        const store = makeStore();
        const proc = makeProc({ status: 'running' });
        store.setCurrentProcess(proc);
        const boundary = { steeringId: 'server-steer', contentOffset: 5, timelineIndex: 1, timestamp: '2026-01-01T00:00:00.000Z' };
        const bridge = {
            enqueue: vi.fn(),
            findTaskByProcessId: () => ({ id: 'task', type: 'chat', status: 'running' }),
            steerProcess: vi.fn(async () => {
                store.setCurrentProcess({ ...proc, status: 'completed' });
                return boundary;
            }),
        };
        const result = await makeService(store, bridge, { newId: () => 'server-steer' })
            .deliver(proc, makeInput({ deliveryMode: 'immediate' }));
        expect(bridge.steerProcess).toHaveBeenCalledWith('proc-1', 'hello', 'server-steer');
        expect(store.turns[0]).toMatchObject({ optimisticId: 'server-steer', steered: true,
            timeline: [{ type: 'steering', steeringId: 'server-steer', contentOffset: 5 }] });
        expect(store.appendConversationTurn.mock.calls[0][2]).toBeUndefined();
        expect(result.events.find(event => event.kind === 'message-steering')).toMatchObject({
            optimisticId: 'server-steer', boundary, userTurn: store.turns[0],
        });
    });

    it('serializes concurrent steers through persistence before dispatching the next boundary', async () => {
        const store = makeStore();
        const proc = makeProc({ status: 'running' });
        store.setCurrentProcess(proc);
        let release!: () => void;
        let entered!: () => void;
        const started = new Promise<void>(resolve => { entered = resolve; });
        const pending = new Promise<void>(resolve => { release = resolve; });
        const steerProcess = vi.fn(async (_id: string, _message: string, steeringId?: string) => {
            if (steeringId === 'first') {
                entered();
                await pending;
            } else {
                expect(store.turns).toHaveLength(1);
                expect(store.turns[0].optimisticId).toBe('first');
            }
            return { steeringId: steeringId!, contentOffset: 0, eventOffset: 0,
                timelineIndex: steeringId === 'first' ? 0 : 1, timestamp: '2026-01-01T00:00:00Z' };
        });
        const service = makeService(store, {
            enqueue: vi.fn(),
            findTaskByProcessId: () => ({ id: 'task', type: 'chat', status: 'running' }),
            steerProcess,
        });
        const first = service.deliver(proc, makeInput({ deliveryMode: 'immediate', optimisticId: 'first' }));
        await started;
        const second = service.deliver(proc, makeInput({ deliveryMode: 'immediate', optimisticId: 'second' }));
        expect(steerProcess).toHaveBeenCalledOnce();
        release();
        const results = await Promise.all([first, second]);
        expect(results.map(result => result.boundary?.timelineIndex)).toEqual([0, 1]);
        expect(store.turns.map(turn => turn.optimisticId)).toEqual(['first', 'second']);
    });

    // Regression: a non-default or changed chat style used to turn every steer
    // into a queued message.
    it.each(['human', 'default', 'direct'] as const)('steers with chat style %s while a turn is running', async chatStyle => {
        const store = makeStore();
        const bridge = {
            enqueue: vi.fn(),
            findTaskByProcessId: vi.fn().mockReturnValue({ id: 't1', type: 'chat', status: 'running' }),
            steerProcess: vi.fn().mockResolvedValue(true),
        };
        const proc = makeProc({ status: 'running', metadata: { chatStyle: 'direct' } });
        const result = await makeService(store, bridge).deliver(proc, makeInput({ deliveryMode: 'immediate', chatStyle }));
        expect(result.path).toBe('steered');
        expect(bridge.steerProcess).toHaveBeenCalledWith('proc-1', 'hello', expect.any(String));
        expect(store.appendPendingMessage).not.toHaveBeenCalled();
    });

    it('queues instead of steering when the task is only queued or the message is not immediate', async () => {
        const store = makeStore();
        const bridge = {
            enqueue: vi.fn(),
            findTaskByProcessId: vi.fn().mockReturnValue({ id: 't1', type: 'chat', status: 'queued' }),
            steerProcess: vi.fn().mockResolvedValue(true),
        };
        const service = makeService(store, bridge);
        expect((await service.deliver(makeProc({ status: 'running' }), makeInput({ deliveryMode: 'immediate' }))).path).toBe('buffered');
        bridge.findTaskByProcessId.mockReturnValue({ id: 't1', type: 'chat', status: 'running' });
        expect((await service.deliver(makeProc({ status: 'running' }), makeInput({ deliveryMode: 'enqueue' }))).path).toBe('buffered');
        expect(bridge.steerProcess).not.toHaveBeenCalled();
    });

    it('buffers without a steering event when the live turn refuses the steer', async () => {
        const store = makeStore();
        const bridge = {
            enqueue: vi.fn(),
            findTaskByProcessId: vi.fn().mockReturnValue({ id: 't1', type: 'chat', status: 'running' }),
            steerProcess: vi.fn().mockResolvedValue(false),
        };
        const result = await makeService(store, bridge).deliver(makeProc({ status: 'running' }), makeInput({ deliveryMode: 'immediate' }));
        expect(result.path).toBe('buffered');
        expect(store.pending).toHaveLength(1);
        expect(store.appendConversationTurn).not.toHaveBeenCalled();
        expect(result.events.map(e => e.kind)).toEqual(['pending-message-added', 'message-queued']);
    });

    it('keeps stable style steering while carrying the selection on queued and direct turns', async () => {
        const block = buildChatStyleBlock('direct')!;
        const proc = makeProc({
            sdkSessionId: 'native-session', status: 'running',
            metadata: { chatStyle: 'direct', chatStyleContext: buildChatStyleContext('direct', block, 0) },
            conversationTurns: [{ role: 'user', content: `${block}\n\nfirst`, turnIndex: 0, timestamp: new Date(), timeline: [] }],
        });
        const store = makeStore(proc.conversationTurns);
        const bridge = { enqueue: vi.fn().mockResolvedValue('queued'),
            findTaskByProcessId: vi.fn().mockReturnValue({ id: 't1', type: 'chat', status: 'running' }),
            steerProcess: vi.fn().mockResolvedValue(true) };
        expect((await makeService(store, bridge).deliver(proc, makeInput({ deliveryMode: 'immediate', chatStyle: 'direct' }))).path)
            .toBe('steered');
        expect(bridge.steerProcess).toHaveBeenCalledOnce();
        bridge.findTaskByProcessId.mockReturnValue(undefined);
        await makeService(store, bridge).deliver({ ...proc, status: 'completed' }, makeInput({ chatStyle: 'human' }));
        expect(bridge.enqueue.mock.calls[0][0].payload.chatStyle).toBe('human');
        const directStore = makeStore();
        const executeFollowUp = vi.fn().mockImplementation(async () => {
            expect(directStore.turns).toHaveLength(1);
        });
        await makeService(directStore, { executeFollowUp }).deliver(makeProc(), makeInput({ chatStyle: 'direct' }));
        expect(executeFollowUp.mock.calls[0][11]).toMatchObject({ chatStyle: 'direct', historyCutoffTurnIndex: 0 });
    });

    it('carries demo restrictions through enqueue, pending drain and direct execution without steering', async () => {
        const marker = { inputAllowed: false } as const;
        const store = makeStore();
        const bridge = { enqueue: vi.fn().mockResolvedValue('demo-task'),
            findTaskByProcessId: vi.fn(), steerProcess: vi.fn().mockResolvedValue(true) };
        const service = makeService(store, bridge);
        await service.deliver(makeProc(), makeInput({ browserDemo: marker }));
        expect(bridge.enqueue.mock.calls[0][0].payload.context.browserDemo).toEqual(marker);
        bridge.findTaskByProcessId.mockReturnValue({ id: 'active', status: 'running' });
        const proc = makeProc({ status: 'running', metadata: { workspaceId: 'owner' } });
        expect((await service.deliver(proc, makeInput({ browserDemo: marker, deliveryMode: 'immediate' }))).path).toBe('buffered');
        expect(bridge.steerProcess).not.toHaveBeenCalled();
        expect(store.pending[0].context?.browserDemo).toEqual(marker);
        expect(pendingMessageTask(proc, store.pending[0]).payload.context).toMatchObject({ browserDemo: marker });
        const executeFollowUp = vi.fn().mockResolvedValue(undefined);
        await makeService(makeStore(), { executeFollowUp }).deliver(makeProc(), makeInput({ browserDemo: marker }));
        expect(executeFollowUp.mock.calls[0][11]).toMatchObject({ browserDemo: marker });
        await makeService(makeStore(), { executeFollowUp }).deliver(makeProc(), makeInput());
        expect(executeFollowUp.mock.calls[1][11].browserDemo).toBeUndefined();
    });

    it('buffers when steering fails for an immediate delivery', async () => {
        const store = makeStore();
        const bridge = {
            enqueue: vi.fn(),
            findTaskByProcessId: vi.fn().mockReturnValue({ id: 't1', type: 'chat', status: 'running' }),
            steerProcess: vi.fn().mockResolvedValue(false),
        };
        const service = makeService(store, bridge);

        const result = await service.deliver(makeProc({ status: 'running' }), makeInput({ deliveryMode: 'immediate' }));

        expect(result.path).toBe('buffered');
        expect(store.appendPendingMessage).toHaveBeenCalledOnce();
        expect(bridge.enqueue).not.toHaveBeenCalled();
        expect(store.appendConversationTurn).not.toHaveBeenCalled();
        expect(result.turnIndex).toBe(-1);
        expect(result.events.map(e => e.kind)).toEqual(['pending-message-added', 'message-queued']);
    });

    it('buffers when the parent task is running with enqueue delivery', async () => {
        const store = makeStore();
        const bridge = {
            enqueue: vi.fn(),
            findTaskByProcessId: vi.fn().mockReturnValue({ id: 't1', type: 'chat', status: 'running' }),
            steerProcess: vi.fn(),
        };
        const service = makeService(store, bridge);

        const result = await service.deliver(makeProc({ status: 'running' }), makeInput({ deliveryMode: 'enqueue' }));

        expect(result.path).toBe('buffered');
        expect(store.appendPendingMessage).toHaveBeenCalledOnce();
        expect(bridge.enqueue).not.toHaveBeenCalled();
    });

    it('returns the pending ID and stores only the opaque origin request ID when buffered', async () => {
        const store = makeStore();
        const bridge = {
            enqueue: vi.fn(),
            findTaskByProcessId: vi.fn().mockReturnValue({ status: 'running' }),
        };
        const result = await makeService(store, bridge, { newId: () => 'pending-1' })
            .deliver(makeProc({ status: 'running' }), makeInput({ relayRequestId: 'origin-123' }));

        expect(result).toMatchObject({ path: 'buffered', turnIndex: -1, pendingMessageId: 'pending-1' });
        expect(store.pending[0]).toMatchObject({ id: 'pending-1', relayRequestId: 'origin-123' });
        expect(store.turns).toHaveLength(0);
        expect(store.pending[0]).not.toHaveProperty('sender');
        expect(result.events[0]).toMatchObject({ kind: 'pending-message-added', pendingMessage: { relayRequestId: 'origin-123' } });
    });

    it('buffers when the parent task is queued', async () => {
        const store = makeStore();
        const bridge = {
            enqueue: vi.fn(),
            findTaskByProcessId: vi.fn().mockReturnValue({ id: 't1', type: 'chat', status: 'queued' }),
        };
        const service = makeService(store, bridge);

        const result = await service.deliver(makeProc({ status: 'queued' }), makeInput());
        expect(result.path).toBe('buffered');
        expect(store.appendPendingMessage).toHaveBeenCalledOnce();
    });

    it('buffers when no parent task is found but the process is non-terminal', async () => {
        const store = makeStore();
        const bridge = { enqueue: vi.fn() }; // no findTaskByProcessId
        const service = makeService(store, bridge);

        const result = await service.deliver(makeProc({ status: 'running' }), makeInput());
        expect(result.path).toBe('buffered');
        expect(bridge.enqueue).not.toHaveBeenCalled();
    });

    it('enqueues a fresh task when terminal and no parent task exists', async () => {
        const store = makeStore();
        const bridge = { enqueue: vi.fn().mockResolvedValue('task-id') };
        const service = makeService(store, bridge);

        const proc = makeProc({ status: 'failed', workingDirectory: '/repo', metadata: { workspaceId: 'ws-9' } });
        const result = await service.deliver(proc, makeInput({
            content: 'retry',
            contentWithContext: 'retry [ctx]',
            selectedSkillNames: ['impl'],
            mode: 'ask',
            model: 'gpt-5',
            effort: 'high',
        }));

        expect(result.path).toBe('enqueued');
        expect(bridge.enqueue).toHaveBeenCalledOnce();
        const call = bridge.enqueue.mock.calls[0][0];
        expect(call.type).toBe('chat');
        expect(call.payload.prompt).toBe('retry [ctx]'); // contentWithContext preferred
        expect(call.payload.processId).toBe('proc-1');
        expect(call.payload.workspaceId).toBe('ws-9');
        expect(call.payload.workingDirectory).toBe('/repo');
        expect(call.payload.context).toEqual({ skills: ['impl'] });
        expect(call.payload.mode).toBe('ask');
        expect(call.payload.model).toBe('gpt-5');
        expect(call.payload.reasoningEffort).toBe('high');
        expect(call.config).toEqual({ reasoningEffort: 'high' });
        // A user turn is appended and status flips to running.
        expect(store.appendConversationTurn).toHaveBeenCalledOnce();
        expect(result.turnIndex).toBe(0);
        expect(result.pendingMessageId).toBeUndefined();
        expect(store.turns[0]).not.toHaveProperty('relayRequestId');
        expect(result.events.map(e => e.kind)).toEqual(['message-queued']);
    });

    it('persists the opaque origin request ID on the enqueued user turn and task', async () => {
        const store = makeStore();
        const bridge = { enqueue: vi.fn().mockResolvedValue('task-id') };
        const result = await makeService(store, bridge).deliver(
            makeProc({ status: 'completed' }),
            makeInput({ relayRequestId: 'origin-456', content: 'private body' }),
        );

        expect(result.path).toBe('enqueued');
        expect(result.pendingMessageId).toBeUndefined();
        expect(store.turns[0]).toMatchObject({ role: 'user', relayRequestId: 'origin-456' });
        expect(bridge.enqueue.mock.calls[0][0].payload).toHaveProperty('relayRequestId', 'origin-456');
        expect(result.events).not.toEqual(expect.arrayContaining([expect.objectContaining({ relayRequestId: 'origin-456' })]));
    });

    it('stamps the sending chat on the user turn without making it an automation', async () => {
        const relayFrom = { source: 'chat' as const, chatId: 'queue_orch', workspaceId: 'ws-1', title: 'Orchestrator', role: 'orchestrator' as const };
        const store = makeStore();
        const bridge = { enqueue: vi.fn().mockResolvedValue('task-id') };
        await makeService(store, bridge).deliver(makeProc({ status: 'completed' }), makeInput({ relayFrom }));
        expect(store.turns[0]).toMatchObject({ role: 'user', turnSource: relayFrom });
        // Display-only: no automation context reaches the task.
        expect(bridge.enqueue.mock.calls[0][0].payload.context).toBeUndefined();

        const buffered = makeStore();
        const running = { enqueue: vi.fn(), findTaskByProcessId: vi.fn().mockReturnValue({ status: 'running' }) };
        await makeService(buffered, running).deliver(makeProc({ status: 'running' }), makeInput({ relayFrom }));
        expect(buffered.pending[0]).toMatchObject({ turnSource: relayFrom });
        expect(buffered.pending[0]).not.toHaveProperty('context');
    });

    it('carries the accepted provider into the enqueue payload', async () => {
        const store = makeStore();
        const bridge = { enqueue: vi.fn().mockResolvedValue('task-id') };
        const service = makeService(store, bridge);

        await service.deliver(
            makeProc({ status: 'completed', metadata: { provider: 'copilot' } }),
            makeInput({ provider: 'codex' }),
        );

        expect(bridge.enqueue.mock.calls[0][0].payload.provider).toBe('codex');
    });

    it('omits provider from the enqueue payload when the input carries none', async () => {
        const store = makeStore();
        const bridge = { enqueue: vi.fn().mockResolvedValue('task-id') };
        const service = makeService(store, bridge);

        await service.deliver(makeProc({ status: 'completed' }), makeInput({}));

        expect(bridge.enqueue.mock.calls[0][0].payload.provider).toBeUndefined();
    });

    it('records the accepted provider on the persisted user turn', async () => {
        const store = makeStore();
        const bridge = { enqueue: vi.fn().mockResolvedValue('task-id') };
        const service = makeService(store, bridge);

        await service.deliver(
            makeProc({ status: 'completed', metadata: { provider: 'copilot' } }),
            makeInput({ provider: 'codex' }),
        );

        const turn = store.appendConversationTurn.mock.calls[0][1](0);
        expect(turn.provider).toBe('codex');
    });

    it('leaves the user turn unattributed when the input carries no provider', async () => {
        const store = makeStore();
        const bridge = { enqueue: vi.fn().mockResolvedValue('task-id') };
        const service = makeService(store, bridge);

        await service.deliver(makeProc({ status: 'completed' }), makeInput({}));

        const turn = store.appendConversationTurn.mock.calls[0][1](0);
        expect(turn.provider).toBeUndefined();
    });

    it('records the active segment on a same-provider user turn', async () => {
        const store = makeStore();
        const bridge = { enqueue: vi.fn().mockResolvedValue('task-id') };
        const service = makeService(store, bridge);

        await service.deliver(
            makeProc({
                status: 'completed',
                activeProviderSession: {
                    provider: 'copilot',
                    sessionId: 'copilot-1',
                    segmentId: 'seg-copilot-1',
                    firstTurnIndex: 0,
                },
            }),
            makeInput({ provider: 'copilot' }),
        );

        const turn = store.appendConversationTurn.mock.calls[0][1](0);
        expect(turn.segmentId).toBe('seg-copilot-1');
    });

    it('leaves a cross-provider user turn without a segment until the target binds one', async () => {
        const store = makeStore();
        const bridge = { enqueue: vi.fn().mockResolvedValue('task-id') };
        const service = makeService(store, bridge);

        await service.deliver(
            makeProc({
                status: 'completed',
                activeProviderSession: {
                    provider: 'copilot',
                    sessionId: 'copilot-1',
                    segmentId: 'seg-copilot-1',
                    firstTurnIndex: 0,
                },
            }),
            makeInput({ provider: 'codex' }),
        );

        const turn = store.appendConversationTurn.mock.calls[0][1](0);
        expect(turn.provider).toBe('codex');
        expect(turn.segmentId).toBeUndefined();
    });

    it('records the accepted provider on a buffered pending message', async () => {
        const store = makeStore();
        const bridge = {
            enqueue: vi.fn(),
            findTaskByProcessId: vi.fn().mockReturnValue({ id: 't1', type: 'chat', status: 'running' }),
            steerProcess: vi.fn(),
        };
        const service = makeService(store, bridge);

        await service.deliver(
            makeProc({ status: 'running', metadata: { provider: 'claude' } }),
            makeInput({ deliveryMode: 'enqueue', provider: 'claude' }),
        );

        expect(store.appendPendingMessage.mock.calls[0][1].provider).toBe('claude');
    });

    it('carries resumeSessionId into the enqueue payload for a cancelled strict resume', async () => {
        const store = makeStore();
        const bridge = { enqueue: vi.fn().mockResolvedValue('task-id') };
        const service = makeService(store, bridge);

        const proc = makeProc({ status: 'cancelled', sdkSessionId: 'sess-x' });
        await service.deliver(proc, makeInput({ resumeSessionId: 'sess-x' }));

        const call = bridge.enqueue.mock.calls[0][0];
        expect(call.payload.resumeSessionId).toBe('sess-x');
    });

    it('falls back to executeFollowUp when the bridge has no enqueue', async () => {
        const store = makeStore();
        const executeFollowUp = vi.fn().mockResolvedValue(undefined);
        const bridge = { executeFollowUp };
        const service = makeService(store, bridge);

        const result = await service.deliver(makeProc({ status: 'completed' }), makeInput({ content: 'go' }));

        expect(result.path).toBe('direct-executed');
        expect(executeFollowUp).toHaveBeenCalledOnce();
        expect(executeFollowUp.mock.calls[0][0]).toBe('proc-1');
        expect(executeFollowUp.mock.calls[0][1]).toBe('go');
        expect(store.appendConversationTurn).toHaveBeenCalledOnce();
        expect(result.turnIndex).toBe(0);
    });

    it.each(['success', 'error', 'cancel'] as const)('retains admitted direct-follow-up images after %s', async outcome => {
        const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-attach-'));
        const imagePath = path.join(tempDir, 'image.png');
        const documentPath = path.join(tempDir, 'document.txt');
        const bytes = Buffer.from('image fixture');
        fs.writeFileSync(imagePath, bytes);
        fs.writeFileSync(documentPath, 'document');
        const controller = new AbortController();
        let settle!: () => void;
        const execution = new Promise<void>((resolve, reject) => {
            settle = () => {
                if (outcome === 'cancel') controller.abort();
                if (outcome === 'success') resolve();
                else reject(new Error(outcome));
            };
        });
        const executeFollowUp = vi.fn(() => execution);
        const store = makeStore();
        const service = makeService(store, { executeFollowUp });
        try {
            const result = await service.deliver(makeProc(), makeInput({
                imageTempDir: tempDir,
                attachments: [{ type: 'file', path: imagePath }, { type: 'file', path: documentPath }],
            }));
            expect(result.path).toBe('direct-executed');
            expect(fs.readFileSync(documentPath, 'utf8')).toBe('document');
            settle();
            // Await the finally callback, not just the underlying SDK promise.
            await vi.waitFor(() => expect(fs.existsSync(documentPath)).toBe(false));
            expect(fs.readFileSync(imagePath)).toEqual(bytes);
            expect(controller.signal.aborted).toBe(outcome === 'cancel');
        } finally {
            fs.rmSync(tempDir, { recursive: true, force: true });
        }
    });

    it('rolls back status and throws FollowUpDeliveryError when enqueue fails', async () => {
        const store = makeStore();
        const bridge = { enqueue: vi.fn().mockRejectedValue(new Error('queue full')) };
        const service = makeService(store, bridge);

        await expect(
            service.deliver(makeProc({ status: 'failed' }), makeInput()),
        ).rejects.toBeInstanceOf(FollowUpDeliveryError);

        // Status rolled back to the prior status; no turn appended.
        expect(store.updateProcess).toHaveBeenCalledWith('proc-1', { status: 'failed' });
        expect(store.appendConversationTurn).not.toHaveBeenCalled();
    });

    it('uses injected time and ID providers for the buffered pending message', async () => {
        const store = makeStore();
        const bridge = {
            enqueue: vi.fn(),
            findTaskByProcessId: vi.fn().mockReturnValue({ id: 't1', type: 'chat', status: 'running' }),
        };
        const fixedDate = new Date('2026-01-02T03:04:05.000Z');
        const service = makeService(store, bridge, { now: () => fixedDate, newId: () => 'fixed-id' });

        await service.deliver(makeProc({ status: 'running' }), makeInput({
            content: 'buffered',
            displayContent: 'buffered',
            model: 'gpt-5',
            effort: 'low',
            mode: 'autopilot',
        }));

        const pending = store.pending[0] as PendingMessage & { reasoningEffort?: string };
        expect(pending.id).toBe('fixed-id');
        expect(pending.createdAt).toBe('2026-01-02T03:04:05.000Z');
        expect(pending.content).toBe('buffered');
        expect(pending.model).toBe('gpt-5');
        expect(pending.reasoningEffort).toBe('low');
        expect(pending.mode).toBe('autopilot');
    });
});

// ============================================================================
// isIdleForProviderSwitch
// ============================================================================

describe('isIdleForProviderSwitch', () => {
    it('is idle for a completed process with no owning task', () => {
        expect(isIdleForProviderSwitch({ status: 'completed' })).toBe(true);
    });
    it('is idle for a cancelled (stopped) process so it can continue elsewhere', () => {
        expect(isIdleForProviderSwitch({ status: 'cancelled' })).toBe(true);
    });
    it('is idle for a failed process so a retry can switch providers', () => {
        expect(isIdleForProviderSwitch({ status: 'failed' })).toBe(true);
    });
    it('is busy while the owning task runs', () => {
        expect(isIdleForProviderSwitch({ status: 'completed' }, 'running')).toBe(false);
    });
    it('is busy while the owning task is queued', () => {
        expect(isIdleForProviderSwitch({ status: 'completed' }, 'queued')).toBe(false);
    });
    it('is idle once the owning task reached a terminal status', () => {
        expect(isIdleForProviderSwitch({ status: 'completed' }, 'completed')).toBe(true);
    });
    it('falls back to a non-terminal process status when the task is gone', () => {
        for (const status of ['queued', 'running', 'cancelling', 'created']) {
            expect(isIdleForProviderSwitch({ status })).toBe(false);
        }
    });
    it('is busy while an ask_user batch is waiting for an answer', () => {
        expect(isIdleForProviderSwitch({
            status: 'completed',
            pendingAskUser: [{ question: 'which one?' }],
        })).toBe(false);
    });
    it('is idle when the only ask_user batch is detached from an ended turn', () => {
        expect(isIdleForProviderSwitch({
            status: 'completed',
            pendingAskUser: [{ question: 'which one?', detached: true }],
        })).toBe(true);
    });
    it('ignores an empty pendingAskUser list', () => {
        expect(isIdleForProviderSwitch({ status: 'completed', pendingAskUser: [] })).toBe(true);
    });
});

// ============================================================================
// steerNoticeOnce
// ============================================================================

describe('ProcessMessageDeliveryService.steerNoticeOnce', () => {
    const running = (extra: Partial<AIProcess> = {}) => makeProc({ status: 'running', metadata: { workspaceId: 'ws-1' } as never, ...extra });
    function setup(proc: AIProcess, bridge: Partial<QueueExecutorBridge> = {}) {
        const store = makeStore();
        store.setCurrentProcess(proc);
        const events: Array<{ type: string }> = [];
        (store as unknown as { emitProcessEvent: (id: string, e: { type: string }) => void }).emitProcessEvent = (_id, e) => { events.push(e); };
        const steerProcess = vi.fn(async () => true as const);
        const service = makeService(store, {
            findTaskByProcessId: vi.fn(() => ({ id: 't', status: 'running' }) as never),
            steerProcess,
            ...bridge,
        }, { now: () => new Date('2026-01-01T00:00:00.000Z') });
        return { store, events, steerProcess, service };
    }

    it('steers the notice into the running turn and records it as a steered user turn', async () => {
        const { store, events, steerProcess, service } = setup(running());
        await expect(service.steerNoticeOnce('ws-1', 'proc-1', 'pr-conflict-steer:t:abc', 'PR #42 now conflicts')).resolves.toBe(true);
        expect(steerProcess).toHaveBeenCalledWith('proc-1', 'PR #42 now conflicts', 'pr-conflict-steer:t:abc');
        expect(store.turns).toHaveLength(1);
        expect(store.turns[0]).toMatchObject({
            role: 'user', content: 'PR #42 now conflicts', steered: true, optimisticId: 'pr-conflict-steer:t:abc',
            timeline: [{ type: 'steering', steeringId: 'pr-conflict-steer:t:abc' }],
        });
        expect(events.map(e => e.type)).toEqual(['message-queued', 'message-steering']);
        expect(store.appendPendingMessage).not.toHaveBeenCalled();
    });

    it('is idempotent per receipt', async () => {
        const { steerProcess, service } = setup(running({ conversationTurns: [{
            role: 'user', content: 'x', timestamp: new Date(), turnIndex: 0, timeline: [], steered: true, optimisticId: 'r1',
        } as ConversationTurn] }));
        await expect(service.steerNoticeOnce('ws-1', 'proc-1', 'r1', 'again')).resolves.toBe(true);
        expect(steerProcess).not.toHaveBeenCalled();
    });

    it.each([
        ['the chat is idle', makeProc({ status: 'completed', metadata: { workspaceId: 'ws-1' } as never }), {}],
        ['its task is only queued', running(), { findTaskByProcessId: vi.fn(() => ({ id: 't', status: 'queued' }) as never) }],
        ['a compaction is pending', running(), { findCompactionTask: vi.fn(() => ({ id: 'c' }) as never) }],
        ['the turn refuses the steer', running(), { steerProcess: vi.fn(async () => false) }],
    ] as const)('never buffers or starts a turn when %s', async (_label, proc, bridge) => {
        const { store, service } = setup(proc, bridge as Partial<QueueExecutorBridge>);
        await expect(service.steerNoticeOnce('ws-1', 'proc-1', 'r1', 'note')).resolves.toBe(false);
        expect(store.turns).toHaveLength(0);
        expect(store.appendPendingMessage).not.toHaveBeenCalled();
    });

    it('gives a message its receipt, once, and keeps it behind those that wait', async () => {
        const { store, service } = setup(running());
        await expect(service.steerNoticeOnce('ws-1', 'proc-1', 'r1', 'result', {})).resolves.toBe(true);
        expect(store.turns[0]).toMatchObject({ content: 'result', relayRequestId: 'r1', steered: true });

        const had = setup(running({ conversationTurns: [{ role: 'user', content: 'x', timestamp: new Date(), turnIndex: 0, timeline: [], relayRequestId: 'r1' } as ConversationTurn] }));
        await expect(had.service.steerNoticeOnce('ws-1', 'proc-1', 'r1', 'result', {})).resolves.toBe(true);
        const waits = setup(running({ pendingMessages: [{ id: 'm', content: 'first', createdAt: '' }] } as Partial<AIProcess>));
        await expect(waits.service.steerNoticeOnce('ws-1', 'proc-1', 'r1', 'result', {})).resolves.toBe(false);
        for (const { steerProcess } of [had, waits]) {expect(steerProcess).not.toHaveBeenCalled();}
    });

    it('says which chat sent a message', async () => {
        const { store, service } = setup(running());
        const relayFrom = { processId: 'queue_lead', title: 'Lead' } as never;
        await service.steerNoticeOnce('ws-1', 'proc-1', 'r1', 'go on', { relayFrom });
        expect(store.turns[0]).toMatchObject({ turnSource: relayFrom });
    });

    it('rejects a chat outside the trigger workspace', async () => {
        const { service } = setup(running());
        await expect(service.steerNoticeOnce('ws-other', 'proc-1', 'r1', 'note')).rejects.toThrow(/originating workspace/);
    });
});
