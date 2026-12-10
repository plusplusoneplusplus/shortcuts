/**
 * Tests for read-only system message injection in ask mode:
 * - Initial chat in ask mode includes READ_ONLY_SYSTEM_MESSAGE
 * - Legacy plan mode is normalized to ask and includes READ_ONLY_SYSTEM_MESSAGE
 * - Initial chat in autopilot mode does NOT include read-only message
 * - Follow-up with mode change ask → autopilot creates fresh session via sendMessage
 * - Follow-up with mode change autopilot → ask creates fresh session with read-only message
 * - Follow-up with same ask mode creates fresh session (no special handling needed)
 * - Legacy plan follow-ups use ask semantics
 * - Multiple transitions: ask → autopilot → ask
 * - The tool block stays identical across an ask → autopilot follow-up
 * - Process metadata is updated with current and previous mode
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';

vi.mock('fs', async (importOriginal) => {
    const actual = await importOriginal<typeof import('fs')>();
    return {
        ...actual,
        existsSync: vi.fn(actual.existsSync),
        readFileSync: vi.fn(actual.readFileSync),
        mkdirSync: vi.fn(),
    };
});

import type { QueuedTask } from '@plusplusoneplusplus/forge';
import { READ_ONLY_SYSTEM_MESSAGE } from '@plusplusoneplusplus/coc-agent-sdk';
import { MODE_SWITCHED_TO_AUTOPILOT_NOTE } from '../../src/server/executors/chat-mode-directive';

/** The read-only prose as it appears inside the user-turn directive. */
const READ_ONLY_DIRECTIVE = READ_ONLY_SYSTEM_MESSAGE.trim();
import { CLITaskExecutor } from '../../src/server/queue/queue-executor-bridge';
import { createMockSDKService } from '../helpers/mock-sdk-service';
import { createMockProcessStore, createCompletedProcessWithSession, createProcessFixture } from '../helpers/mock-process-store';

// ============================================================================
// Mock CopilotSDKService
// ============================================================================

const sdkMocks = createMockSDKService();

vi.mock('@plusplusoneplusplus/coc-agent-sdk', async (importOriginal) => {
    const actual = await importOriginal<typeof import('@plusplusoneplusplus/coc-agent-sdk')>();
    return {
        ...actual,
        sdkServiceRegistry: { getOrThrow: () => sdkMocks.service },
    };
});

vi.mock('../../src/ai-invoker', () => ({
    createCLIAIInvoker: vi.fn().mockReturnValue(vi.fn()),
}));

const mockLoadImages = vi.fn().mockResolvedValue([]);
vi.mock('@plusplusoneplusplus/coc-server', async (importOriginal) => {
    const actual = await importOriginal<typeof import('@plusplusoneplusplus/coc-server')>();
    return {
        ...actual,
        cleanupTempDir: vi.fn(),
        ImageBlobStore: {
            loadImages: (...args: any[]) => mockLoadImages(...args),
            saveImages: vi.fn(),
            deleteImages: vi.fn(),
            getBlobsDir: vi.fn(),
        },
    };
});

// ============================================================================
// Helpers
// ============================================================================

function chatTask(mode: 'ask' | 'plan' | 'autopilot', prompt = 'Hello'): QueuedTask {
    return {
        id: 'task-' + Math.random().toString(36).substring(7),
        type: 'chat',
        priority: 'normal',
        status: 'running',
        createdAt: Date.now(),
        payload: {
            kind: 'chat',
            mode,
            prompt,
        },
        config: {},
        displayName: prompt,
    };
}

function followUpTask(processId: string, prompt: string, mode?: 'ask' | 'plan' | 'autopilot'): QueuedTask {
    return {
        id: 'fu-' + Math.random().toString(36).substring(7),
        type: 'chat',
        priority: 'normal',
        status: 'running',
        createdAt: Date.now(),
        payload: {
            kind: 'chat',
            processId,
            prompt,
            mode: mode ?? 'ask',
        },
        config: {},
        displayName: prompt,
    };
}

function createProcessWithMode(id: string, sessionId: string, mode: string) {
    return createProcessFixture({
        id,
        status: 'completed',
        sdkSessionId: sessionId,
        metadata: { type: 'chat', mode },
        conversationTurns: [
            { role: 'user', content: 'initial', timestamp: new Date(), turnIndex: 0, timeline: [] },
            { role: 'assistant', content: 'reply', timestamp: new Date(), turnIndex: 1, timeline: [] },
        ],
    });
}

function forEachPlanResponse(items = [
    { id: 'item-1', title: 'First item', prompt: 'Do first', status: 'pending' as const },
]) {
    return `Readable proposed plan.\n\n\`\`\`json\n${JSON.stringify({ items }, null, 2)}\n\`\`\``;
}

// ============================================================================
// Tests — Initial Chat Session
// ============================================================================

describe('ask mode system message — initial chat', () => {
    let store: ReturnType<typeof createMockProcessStore>;

    beforeEach(() => {
        store = createMockProcessStore();
        sdkMocks.resetAll();
        sdkMocks.mockIsAvailable.mockResolvedValue({ available: true });
        sdkMocks.mockSendMessage.mockResolvedValue({
            success: true,
            response: 'AI response',
            sessionId: 'sess-1',
        });
    });

    it('should include read-only systemMessage when chat starts in ask mode', async () => {
        const executor = new CLITaskExecutor(store, { aiService: sdkMocks.service });
        const task = chatTask('ask');

        await executor.execute(task);

        expect(sdkMocks.mockSendMessage).toHaveBeenCalledTimes(1);
        const callArgs = sdkMocks.mockSendMessage.mock.calls[0][0];
        // The directive rides the user turn; the system message stays
        // mode-invariant so a mode toggle keeps the cached prefix.
        expect(callArgs.prompt).toContain(READ_ONLY_DIRECTIVE);
        expect(callArgs.systemMessage?.content ?? '').not.toContain(READ_ONLY_DIRECTIVE);
    });

    it('discloses the directive on the user turn the chat UI renders', async () => {
        // The directive is part of the message the model got, so the transcript
        // shows it — but the user's own text must survive intact after it.
        const executor = new CLITaskExecutor(store, { aiService: sdkMocks.service });
        const task = chatTask('ask', 'Hello');

        await executor.execute(task);

        const callArgs = sdkMocks.mockSendMessage.mock.calls[0][0];
        expect(callArgs.prompt).toContain(READ_ONLY_DIRECTIVE);

        const stored = await store.getProcess(task.processId!);
        const userTurn = stored?.conversationTurns?.[0];
        expect(userTurn?.role).toBe('user');
        expect(userTurn?.content).toContain(READ_ONLY_DIRECTIVE);
        expect(userTurn?.content?.endsWith('Hello')).toBe(true);
        // The preview and the stored full prompt record what the user asked,
        // not what the server added — they drive the chat list and the title.
        expect(stored?.promptPreview).toBe('Hello');
        expect(stored?.fullPrompt).toBe('Hello');
    });

    it('leaves an autopilot first turn undisclosed — nothing was injected', async () => {
        const executor = new CLITaskExecutor(store, { aiService: sdkMocks.service });
        const task = chatTask('autopilot', 'Do it');

        await executor.execute(task);

        const stored = await store.getProcess(task.processId!);
        expect(stored?.conversationTurns?.[0]?.content).toBe('Do it');
    });

    it('should include For Each generation guidance without changing the visible user prompt', async () => {
        const executor = new CLITaskExecutor(store, { aiService: sdkMocks.service });
        const task = chatTask('ask', 'Split this work into three tasks');
        (task.payload as any).workspaceId = 'ws-1';
        (task.payload as any).context = {
            forEach: {
                kind: 'generation',
                workspaceId: 'ws-1',
                generationId: 'for-each-gen-1',
                childMode: 'ask',
                originalRequest: 'Split this work into three tasks',
                status: 'draft',
            },
        };

        await executor.execute(task);

        expect(sdkMocks.mockSendMessage).toHaveBeenCalledTimes(1);
        const callArgs = sdkMocks.mockSendMessage.mock.calls[0][0];
        expect(callArgs.prompt).toContain('Split this work into three tasks');
        expect(callArgs.systemMessage?.content).toContain('visible CoC For Each item-plan generation chat');
        expect(callArgs.systemMessage?.content).toContain('Advanced JSON');
    });

    it('should persist latest valid For Each generation plan metadata after the initial assistant turn', async () => {
        sdkMocks.mockSendMessage.mockResolvedValueOnce({
            success: true,
            response: forEachPlanResponse([
                { id: 'item-1', title: 'First item', prompt: 'Do first', status: 'pending' as const },
                { id: 'item-2', title: 'Second item', prompt: 'Do second', dependsOn: ['item-1'], status: 'pending' as const },
            ]),
            sessionId: 'sess-1',
        });
        const executor = new CLITaskExecutor(store, { aiService: sdkMocks.service });
        const task = chatTask('ask', 'Split this work into items');
        (task.payload as any).workspaceId = 'ws-1';
        (task.payload as any).context = {
            forEach: {
                kind: 'generation',
                workspaceId: 'ws-1',
                generationId: 'for-each-gen-1',
                childMode: 'ask',
                originalRequest: 'Split this work into items',
                status: 'draft',
            },
        };

        await executor.execute(task);

        const updated = await store.getProcess(task.processId!);
        expect(updated?.metadata?.forEach).toMatchObject({
            kind: 'generation',
            latestItemCount: 2,
            latestPlanTurnIndex: 1,
            latestPlan: {
                turnIndex: 1,
                childMode: 'ask',
                items: [
                    { id: 'item-1', title: 'First item', prompt: 'Do first', status: 'pending' },
                    { id: 'item-2', title: 'Second item', prompt: 'Do second', dependsOn: ['item-1'], status: 'pending' },
                ],
            },
        });
        expect((updated?.metadata?.forEach as any).lastPlanError).toBeUndefined();
    });

    it('should NOT include read-only systemMessage when chat starts in autopilot mode', async () => {
        const executor = new CLITaskExecutor(store, { aiService: sdkMocks.service });
        const task = chatTask('autopilot');

        await executor.execute(task);

        expect(sdkMocks.mockSendMessage).toHaveBeenCalledTimes(1);
        const callArgs = sdkMocks.mockSendMessage.mock.calls[0][0];
        // The read-only directive is nowhere: not in the (mode-invariant)
        // system message, and not on the user turn either.
        expect(callArgs.systemMessage?.content ?? '').not.toContain(READ_ONLY_DIRECTIVE);
        expect(callArgs.prompt).not.toContain(READ_ONLY_DIRECTIVE);
    });

    it('should normalize legacy plan mode to ask for initial chat', async () => {
        const executor = new CLITaskExecutor(store, { aiService: sdkMocks.service });
        const task = chatTask('plan');

        await executor.execute(task);

        expect(sdkMocks.mockSendMessage).toHaveBeenCalledTimes(1);
        const callArgs = sdkMocks.mockSendMessage.mock.calls[0][0];
        expect(callArgs.mode).toBe('interactive');
        expect(callArgs.prompt).toContain(READ_ONLY_DIRECTIVE);
    });
});

// ============================================================================
// Tests — Follow-Up Mode Transitions
// ============================================================================

describe('ask mode system message — follow-up transitions', () => {
    let store: ReturnType<typeof createMockProcessStore>;

    beforeEach(() => {
        store = createMockProcessStore();
        sdkMocks.resetAll();
        sdkMocks.mockIsAvailable.mockResolvedValue({ available: true });
        sdkMocks.mockSendMessage.mockResolvedValue({
            success: true,
            response: 'Follow-up response',
            sessionId: 'sess-1',
        });
    });

    it('should create fresh session via sendMessage when transitioning from ask → autopilot', async () => {
        const proc = createProcessWithMode('proc-1', 'sess-1', 'ask');
        await store.addProcess(proc);

        const executor = new CLITaskExecutor(store, { aiService: sdkMocks.service });
        const task = followUpTask('proc-1', 'do something', 'autopilot');

        await executor.execute(task);

        // Follow-up creates a fresh session via sendMessage — no session destroy needed
        expect(sdkMocks.mockSendMessage).toHaveBeenCalledTimes(1);
        const callArgs = sdkMocks.mockSendMessage.mock.calls[0][0];
        expect(callArgs.mode).toBe('autopilot');
        // The read-only constraint is dropped, and the turn says so explicitly
        // — the block is still sitting in the conversation history.
        expect(callArgs.systemMessage?.content ?? '').not.toContain(READ_ONLY_DIRECTIVE);
        expect(callArgs.prompt).not.toContain(READ_ONLY_DIRECTIVE);
        expect(callArgs.prompt).toContain(MODE_SWITCHED_TO_AUTOPILOT_NOTE);
    });

    it('should keep the tool block identical across an ask → autopilot follow-up', async () => {
        // The tool block is serialized before `system` and `messages`, so any
        // per-mode difference invalidates the whole conversation's prefix cache
        // on the resumed session. Two turns on the same process, mode toggled
        // between them, must produce the same tool names.
        const proc = createProcessWithMode('proc-tool-invariant', 'sess-1', 'ask');
        await store.addProcess(proc);

        const executor = new CLITaskExecutor(store, {
            aiService: sdkMocks.service,
            askUser: { enabled: true },
        } as any);

        await executor.execute(followUpTask('proc-tool-invariant', 'what is this?', 'ask'));
        await executor.execute(followUpTask('proc-tool-invariant', 'now go do it', 'autopilot'));

        const toolNames = (index: number) =>
            ((sdkMocks.mockSendMessage.mock.calls[index][0] as any).tools ?? [])
                .map((tool: any) => tool.name).sort();

        expect(toolNames(0)).toContain('ask_user');
        expect(toolNames(1)).toEqual(toolNames(0));
    });

    it('should create fresh session with read-only message when transitioning from autopilot → ask', async () => {
        const proc = createProcessWithMode('proc-1', 'sess-1', 'autopilot');
        await store.addProcess(proc);

        const executor = new CLITaskExecutor(store, { aiService: sdkMocks.service });
        const task = followUpTask('proc-1', 'what is this?', 'ask');

        await executor.execute(task);

        // Follow-up creates a fresh session via sendMessage — no session destroy needed
        expect(sdkMocks.mockSendMessage).toHaveBeenCalledTimes(1);
        const callArgs = sdkMocks.mockSendMessage.mock.calls[0][0];
        expect(callArgs.mode).toBe('interactive');
        // Read-only is restated on the user turn, not in the system message
        expect(callArgs.prompt).toContain(READ_ONLY_DIRECTIVE);
        expect(callArgs.systemMessage?.content ?? '').not.toContain(READ_ONLY_DIRECTIVE);
    });

    it('should keep For Each generation guidance on refinement follow-ups', async () => {
        const proc = createProcessWithMode('proc-1', 'sess-1', 'ask');
        proc.metadata = {
            ...proc.metadata,
            forEach: {
                kind: 'generation',
                workspaceId: 'ws-1',
                generationId: 'for-each-gen-1',
                childMode: 'ask',
                originalRequest: 'Split this work into items',
                status: 'draft',
            },
        };
        await store.addProcess(proc);

        const executor = new CLITaskExecutor(store, { aiService: sdkMocks.service });
        const task = followUpTask('proc-1', 'split item 2 into two items', 'ask');

        await executor.execute(task);

        expect(sdkMocks.mockSendMessage).toHaveBeenCalledTimes(1);
        const callArgs = sdkMocks.mockSendMessage.mock.calls[0][0];
        expect(callArgs.prompt).toContain('split item 2 into two items');
        expect(callArgs.systemMessage?.content).toContain('visible CoC For Each item-plan generation chat');
        expect(callArgs.systemMessage?.content).toContain('return the complete latest proposed plan');
    });

    it('should replace the persisted latest For Each plan after a valid refinement follow-up', async () => {
        sdkMocks.mockSendMessage.mockResolvedValueOnce({
            success: true,
            response: forEachPlanResponse([
                { id: 'item-1', title: 'Refined item', prompt: 'Do refined work', status: 'pending' as const },
            ]),
            sessionId: 'sess-1',
        });
        const proc = createProcessWithMode('proc-1', 'sess-1', 'ask');
        proc.metadata = {
            ...proc.metadata,
            forEach: {
                kind: 'generation',
                workspaceId: 'ws-1',
                generationId: 'for-each-gen-1',
                childMode: 'ask',
                originalRequest: 'Split this work into items',
                status: 'draft',
                latestItemCount: 2,
                latestPlanTurnIndex: 1,
                latestPlan: {
                    turnIndex: 1,
                    childMode: 'ask',
                    items: [
                        { id: 'item-1', title: 'Old item', prompt: 'Do old work', status: 'pending' },
                        { id: 'item-2', title: 'Old second', prompt: 'Do old second', status: 'pending' },
                    ],
                },
            },
        };
        await store.addProcess(proc);

        const executor = new CLITaskExecutor(store, { aiService: sdkMocks.service });
        const task = followUpTask('proc-1', 'make this smaller', 'ask');

        await executor.execute(task);

        const updated = await store.getProcess('proc-1');
        expect(updated?.metadata?.forEach).toMatchObject({
            latestItemCount: 1,
            latestPlanTurnIndex: 2,
            latestPlan: {
                turnIndex: 2,
                childMode: 'ask',
                items: [
                    { id: 'item-1', title: 'Refined item', prompt: 'Do refined work', status: 'pending' },
                ],
            },
        });
        expect((updated?.metadata?.forEach as any).lastPlanError).toBeUndefined();
    });

    it('should record invalid refinement output without clobbering the previous valid For Each plan', async () => {
        sdkMocks.mockSendMessage.mockResolvedValueOnce({
            success: true,
            response: 'I could not produce Advanced JSON.',
            sessionId: 'sess-1',
        });
        const proc = createProcessWithMode('proc-1', 'sess-1', 'ask');
        proc.metadata = {
            ...proc.metadata,
            forEach: {
                kind: 'generation',
                workspaceId: 'ws-1',
                generationId: 'for-each-gen-1',
                childMode: 'ask',
                originalRequest: 'Split this work into items',
                status: 'draft',
                latestItemCount: 1,
                latestPlanTurnIndex: 1,
                latestPlan: {
                    turnIndex: 1,
                    childMode: 'ask',
                    items: [
                        { id: 'item-1', title: 'Previous item', prompt: 'Do previous work', status: 'pending' },
                    ],
                },
            },
        };
        await store.addProcess(proc);

        const executor = new CLITaskExecutor(store, { aiService: sdkMocks.service });
        const task = followUpTask('proc-1', 'split item 1 differently', 'ask');

        await executor.execute(task);

        const updated = await store.getProcess('proc-1');
        expect(updated?.metadata?.forEach).toMatchObject({
            latestItemCount: 1,
            latestPlanTurnIndex: 1,
            latestPlan: {
                turnIndex: 1,
                items: [
                    { id: 'item-1', title: 'Previous item', prompt: 'Do previous work', status: 'pending' },
                ],
            },
            lastPlanError: 'Assistant output did not include an Advanced JSON item plan',
            lastPlanErrorTurnIndex: 2,
        });
    });

    it('should NOT destroy session when follow-up stays in ask mode', async () => {
        const proc = createProcessWithMode('proc-1', 'sess-1', 'ask');
        await store.addProcess(proc);

        const executor = new CLITaskExecutor(store, { aiService: sdkMocks.service });
        const task = followUpTask('proc-1', 'another question', 'ask');

        await executor.execute(task);

        // No session re-creation needed when mode doesn't change
    });

    it('should normalize autopilot → legacy plan follow-up to ask semantics', async () => {
        const proc = createProcessWithMode('proc-1', 'sess-1', 'autopilot');
        await store.addProcess(proc);

        const executor = new CLITaskExecutor(store, { aiService: sdkMocks.service });
        const task = followUpTask('proc-1', 'create a plan', 'plan');

        await executor.execute(task);

        const callArgs = sdkMocks.mockSendMessage.mock.calls[0][0];
        expect(callArgs.mode).toBe('interactive');
        expect(callArgs.prompt).toContain(READ_ONLY_DIRECTIVE);
        const updated = await store.getProcess('proc-1');
        expect(updated?.metadata?.mode).toBe('ask');
        expect(updated?.metadata?.previousMode).toBe('autopilot');
    });

    it('should normalize stored legacy plan metadata before autopilot follow-up', async () => {
        const proc = createProcessWithMode('proc-1', 'sess-1', 'plan');
        await store.addProcess(proc);

        const executor = new CLITaskExecutor(store, { aiService: sdkMocks.service });
        const task = followUpTask('proc-1', 'execute plan', 'autopilot');

        await executor.execute(task);

        const updated = await store.getProcess('proc-1');
        expect(updated?.metadata?.mode).toBe('autopilot');
        expect(updated?.metadata?.previousMode).toBe('ask');
    });

    it('should update process metadata with current and previous mode', async () => {
        const proc = createProcessWithMode('proc-1', 'sess-1', 'ask');
        await store.addProcess(proc);

        const executor = new CLITaskExecutor(store, { aiService: sdkMocks.service });
        const task = followUpTask('proc-1', 'implement it', 'autopilot');

        await executor.execute(task);

        // Check that metadata was updated
        const updated = await store.getProcess('proc-1');
        expect(updated?.metadata?.mode).toBe('autopilot');
        expect(updated?.metadata?.previousMode).toBe('ask');
    });

    it('should handle multiple transitions: ask → autopilot → ask', async () => {
        // Start with ask mode
        const proc = createProcessWithMode('proc-1', 'sess-1', 'ask');
        await store.addProcess(proc);

        const executor = new CLITaskExecutor(store, { aiService: sdkMocks.service });

        // ask → autopilot: fresh session, no read-only message
        const task1 = followUpTask('proc-1', 'implement', 'autopilot');
        await executor.execute(task1);
        expect(sdkMocks.mockSendMessage).toHaveBeenCalledTimes(1);
        let callArgs = sdkMocks.mockSendMessage.mock.calls[0][0];
        expect(callArgs.mode).toBe('autopilot');

        sdkMocks.mockSendMessage.mockClear();
        sdkMocks.mockSendMessage.mockResolvedValue({
            success: true, response: 'ok', sessionId: 'sess-2',
        });

        // autopilot → ask: fresh session, read-only message injected
        const task2 = followUpTask('proc-1', 'explain', 'ask');
        await executor.execute(task2);
        expect(sdkMocks.mockSendMessage).toHaveBeenCalledTimes(1);
        callArgs = sdkMocks.mockSendMessage.mock.calls[0][0];
        expect(callArgs.mode).toBe('interactive');
        expect(callArgs.prompt).toContain(READ_ONLY_DIRECTIVE);

        // No session destroy needed — each follow-up creates a fresh session

        // Verify final metadata
        const final = await store.getProcess('proc-1');
        expect(final?.metadata?.mode).toBe('ask');
        expect(final?.metadata?.previousMode).toBe('autopilot');
    });
});

// ============================================================================
// Tests — READ_ONLY_SYSTEM_MESSAGE constant
// ============================================================================

describe('READ_ONLY_SYSTEM_MESSAGE constant', () => {
    it('should be wrapped in the coc-read-only-mode tag', () => {
        expect(READ_ONLY_SYSTEM_MESSAGE).toContain('<coc-read-only-mode>');
        expect(READ_ONLY_SYSTEM_MESSAGE).toContain('</coc-read-only-mode>');
    });

    it('should mention read-only mode', () => {
        expect(READ_ONLY_SYSTEM_MESSAGE).toContain('read-only mode');
    });

    it('should allow plan file exception', () => {
        expect(READ_ONLY_SYSTEM_MESSAGE).toContain('plan file');
    });

    it('should mention the attached note file exception', () => {
        expect(READ_ONLY_SYSTEM_MESSAGE).toContain('attached note file');
    });
});

// ============================================================================
// Tests — Plan-Folder Auto-Folder Location Block in System Message
// ============================================================================

describe('ask mode plan save-location guidance', () => {
    let store: ReturnType<typeof createMockProcessStore>;

    beforeEach(() => {
        store = createMockProcessStore();
        sdkMocks.resetAll();
        sdkMocks.mockIsAvailable.mockResolvedValue({ available: true });
        sdkMocks.mockSendMessage.mockResolvedValue({
            success: true,
            response: 'AI response',
            sessionId: 'sess-1',
        });
    });

    it('should NOT include auto-folder block when task has no workingDirectory', async () => {
        const executor = new CLITaskExecutor(store, { aiService: sdkMocks.service });
        const task = chatTask('ask');

        await executor.execute(task);

        const callArgs = sdkMocks.mockSendMessage.mock.calls[0][0];
        expect(callArgs.prompt).toContain(READ_ONLY_DIRECTIVE);
        expect(callArgs.systemMessage?.content ?? '').not.toContain('<chosen-folder>');
    });

    it('should nest the plan destination in the ask directive when workingDirectory is set', async () => {
        const executor = new CLITaskExecutor(store, { aiService: sdkMocks.service });
        const task: QueuedTask = {
            id: 'task-wd',
            type: 'chat',
            priority: 'normal',
            status: 'running',
            createdAt: Date.now(),
            payload: { kind: 'chat', mode: 'ask', prompt: 'Hello', workingDirectory: '/fake/workspace' },
            config: {},
            displayName: 'Hello',
        };

        await executor.execute(task);

        const callArgs = sdkMocks.mockSendMessage.mock.calls[0][0];
        expect(callArgs.prompt).toContain('<coc-read-only-mode>');
        expect(callArgs.prompt).toContain('<chosen-folder>');
        expect(callArgs.prompt).toContain('<descriptive-name>.plan.md');
        expect(callArgs.systemMessage?.content ?? '').not.toContain('<chosen-folder>');
    });

    it('should nest the plan destination for legacy plan mode when workingDirectory is set', async () => {
        const executor = new CLITaskExecutor(store, { aiService: sdkMocks.service });
        const task: QueuedTask = {
            id: 'task-plan-wd',
            type: 'chat',
            priority: 'normal',
            status: 'running',
            createdAt: Date.now(),
            payload: { kind: 'chat', mode: 'plan', prompt: 'Plan something', workingDirectory: '/fake/workspace' },
            config: {},
            displayName: 'Plan something',
        };

        await executor.execute(task);

        const callArgs = sdkMocks.mockSendMessage.mock.calls[0][0];
        expect(callArgs.prompt).toContain('<coc-read-only-mode>');
        expect(callArgs.prompt).toContain('<chosen-folder>');
        expect(callArgs.systemMessage?.content ?? '').not.toContain('<chosen-folder>');
    });

    it('should give autopilot no plan destination at all', async () => {
        const executor = new CLITaskExecutor(store, { aiService: sdkMocks.service });
        const task: QueuedTask = {
            id: 'task-auto-wd',
            type: 'chat',
            priority: 'normal',
            status: 'running',
            createdAt: Date.now(),
            payload: { kind: 'chat', mode: 'autopilot', prompt: 'Do stuff', workingDirectory: '/fake/workspace' },
            config: {},
            displayName: 'Do stuff',
        };

        await executor.execute(task);

        const callArgs = sdkMocks.mockSendMessage.mock.calls[0][0];
        // The destination is an ask-mode exception, so autopilot receives
        // neither it nor the read-only rules it belongs to.
        expect(callArgs.systemMessage?.content ?? '').not.toContain('<chosen-folder>');
        expect(callArgs.prompt).not.toContain('<chosen-folder>');
        expect(callArgs.systemMessage?.content ?? '').not.toContain(READ_ONLY_DIRECTIVE);
        expect(callArgs.prompt).not.toContain(READ_ONLY_DIRECTIVE);
    });
});
