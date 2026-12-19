/**
 * ProcessLifecycleRunner — selected-skills directive tests.
 */

import * as path from 'node:path';
import * as fs from 'node:fs';
import * as os from 'node:os';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type { QueuedTask } from '@plusplusoneplusplus/forge';
import { getLogger } from '@plusplusoneplusplus/coc-core';
import { ProcessLifecycleRunner, asPlanFilePath } from '../../../src/server/executors/process-lifecycle-runner';
import type { LifecycleRunnerOptions } from '../../../src/server/executors/process-lifecycle-runner';
import { createMockProcessStore } from '../helpers/mock-process-store';
import { rehydrateImagesIfNeeded } from '../../../src/server/executors/image-store';

// ============================================================================
// Mocks
// ============================================================================

// Stub image-store to avoid temp-file side effects
vi.mock('../../../src/server/executors/image-store', async importOriginal => ({
    ...await importOriginal<typeof import('../../../src/server/executors/image-store')>(),
    saveImagesToTempFiles: vi.fn().mockReturnValue({ tempDir: undefined, attachments: [] }),
    rehydrateImagesIfNeeded: vi.fn().mockResolvedValue(undefined),
}));

// Stub output-file-manager to avoid disk writes
vi.mock('../../../src/server/processes/output-file-manager', () => ({
    OutputFileManager: { saveOutput: vi.fn().mockResolvedValue(undefined) },
}));

// ============================================================================
// Helpers
// ============================================================================

function makeTask(overrides: Partial<QueuedTask> = {}): QueuedTask {
    return {
        id: 'task-1',
        type: 'chat',
        displayName: 'test',
        priority: 1,
        addedAt: new Date(),
        config: { model: undefined },
        payload: {
            kind: 'chat',
            prompt: 'Hello world',
            workspaceId: 'ws-abc',
        } as any,
        ...overrides,
    } as QueuedTask;
}

function makeOpts(overrides: Partial<LifecycleRunnerOptions> = {}): LifecycleRunnerOptions {
    return {
        cancelledTasks: new Set<string>(),
        executeFollowUpFn: vi.fn().mockResolvedValue(undefined),
        executeByTypeFn: vi.fn().mockResolvedValue({ response: 'done' }),
        getWorkingDirectoryFn: vi.fn().mockReturnValue('/tmp'),
        ...overrides,
    };
}

// ============================================================================
// Selected-skills directive in initial turn
// ============================================================================

describe('ProcessLifecycleRunner browser activation', () => {
    it.each([true, false])('carries queued demo restriction only when the accepted context has it (demo=%s)', async demo => {
        const store = createMockProcessStore();
        await store.addProcess({ id: 'existing-chat', type: 'chat', status: 'running', startTime: new Date(),
            promptPreview: '', fullPrompt: '', metadata: { workspaceId: 'ws-abc' } });
        const runner = new ProcessLifecycleRunner(store, undefined, vi.fn());
        const opts = makeOpts();
        const task = makeTask({ payload: { kind: 'chat', processId: 'existing-chat', mode: 'ask', prompt: 'Explain',
            workspaceId: 'ws-abc', context: demo ? { browserDemo: { inputAllowed: false } } : {} } });
        expect((await runner.run(task, opts)).success).toBe(true);
        const execute = vi.mocked(opts.executeFollowUpFn);
        expect(execute.mock.calls[0][11]?.browserDemo).toEqual(demo ? { inputAllowed: false } : undefined);
    });
    it('materializes accepted initial activation into durable process metadata', async () => {
        const store = createMockProcessStore();
        const runner = new ProcessLifecycleRunner(store, undefined, vi.fn());
        const task = makeTask({ payload: {
            kind: 'chat', mode: 'ask', prompt: '/browser browse', workspaceId: 'ws-abc',
            context: { browserMode: true },
        } });
        expect((await runner.run(task, makeOpts({ getWorkingDirectoryFn: () => undefined }))).success).toBe(true);
        expect((await store.getProcess('queue_task-1'))?.metadata?.browserMode).toBe(true);
        expect((await store.getProcess('queue_task-1'))?.metadata?.workspaceId).toBe('ws-abc');
    });
});

describe('ProcessLifecycleRunner — admitted attachment cancellation', () => {
    let tempDir: string;
    beforeEach(() => {
        tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-attach-'));
    });
    afterEach(() => fs.rmSync(tempDir, { recursive: true, force: true }));

    it.each([false, true])('retains prepared images on cancellation before execution (follow-up=%s)', async followUp => {
        vi.clearAllMocks();
        const store = createMockProcessStore();
        if (followUp) {
            await store.addProcess({
                id: 'existing-chat', type: 'chat', status: 'running', startTime: new Date(),
                promptPreview: '', fullPrompt: '', metadata: { workspaceId: 'ws-abc' },
            });
        }
        const imagePath = path.join(tempDir, 'image.png');
        const documentPath = path.join(tempDir, 'document.txt');
        const bytes = Buffer.from('image fixture');
        fs.writeFileSync(imagePath, bytes);
        fs.writeFileSync(documentPath, 'document');
        const task = makeTask({
            payload: { kind: 'chat', mode: 'ask', prompt: 'Describe this image',
                imageTempDir: tempDir,
                attachments: [{ type: 'file', path: imagePath }, { type: 'file', path: documentPath }],
                ...(followUp ? { processId: 'existing-chat' } : {}) },
        });
        const options = makeOpts({ cancelledTasks: new Set([task.id]) });
        const runner = new ProcessLifecycleRunner(store, 'test-data', vi.fn());
        expect((await runner.run(task, options)).success).toBe(false);
        expect(fs.readFileSync(imagePath)).toEqual(bytes);
        expect(fs.existsSync(documentPath)).toBe(false);
        expect(options.executeByTypeFn).not.toHaveBeenCalled();
        expect(options.executeFollowUpFn).not.toHaveBeenCalled();
    });

    it('retains admitted follow-up images when marking the process running fails', async () => {
        const store = createMockProcessStore();
        vi.mocked(store.updateProcess).mockRejectedValueOnce(new Error('store failure'));
        const imagePath = path.join(tempDir, 'image.png');
        const bytes = Buffer.from('image fixture');
        fs.writeFileSync(imagePath, bytes);
        const task = makeTask({
            payload: { kind: 'chat', mode: 'ask', prompt: 'Describe this image',
                processId: 'existing-chat', imageTempDir: tempDir,
                attachments: [{ type: 'file', path: imagePath }] },
        });
        const options = makeOpts();
        const runner = new ProcessLifecycleRunner(store, undefined, vi.fn());
        expect((await runner.run(task, options)).success).toBe(false);
        expect(fs.readFileSync(imagePath)).toEqual(bytes);
        expect(options.executeFollowUpFn).not.toHaveBeenCalled();
    });
});

describe('ProcessLifecycleRunner — custom title seeding', () => {
    it.each(['cancelling', 'cancelled'] as const)('preserves %s when a cancelled follow-up reaches execution', async status => {
        const store = createMockProcessStore();
        await store.addProcess({
            id: 'fixture', status, type: 'chat', startTime: new Date(), promptPreview: 'test',
        });
        const runner = new ProcessLifecycleRunner(store, undefined, vi.fn());
        const task = makeTask({ payload: { kind: 'chat', mode: 'ask', prompt: 'test', processId: 'fixture' } });
        const opts = makeOpts({ cancelledTasks: new Set([task.id]) });
        expect((await runner.run(task, opts)).success).toBe(false);
        expect((await store.getProcess('fixture'))?.status).toBe(status);
        expect(opts.executeFollowUpFn).not.toHaveBeenCalled();
    });

    it('does not materialize or execute a task cancelled during preparation', async () => {
        const store = createMockProcessStore();
        const runner = new ProcessLifecycleRunner(store, undefined, vi.fn());
        const task = makeTask();
        const opts = makeOpts();
        vi.mocked(rehydrateImagesIfNeeded).mockImplementationOnce(async () => {
            task.status = 'cancelled';
            opts.cancelledTasks.add(task.id);
        });
        expect(await runner.run(task, opts)).toMatchObject({ success: false, error: new Error('Task cancelled') });
        expect(store.addProcess).not.toHaveBeenCalled();
        expect(opts.executeByTypeFn).not.toHaveBeenCalled();
    });
    it.each([undefined, 'Delegated helper'])('seeds only supplied custom titles (%s)', async customTitle => {
        const store = createMockProcessStore();
        const runner = new ProcessLifecycleRunner(store, '/data-dir', vi.fn());
        const task = makeTask({
            displayName: 'Replaceable queue name',
            payload: { kind: 'chat', mode: 'ask', prompt: 'Hello', customTitle },
        });
        expect((await runner.run(task, makeOpts())).success).toBe(true);
        const process = await store.getProcess(`queue_${task.id}`);
        expect(process?.customTitle).toBe(customTitle);
        if (customTitle === undefined) expect(process).not.toHaveProperty('customTitle');
    });

    it('does not rename an existing process from a follow-up payload', async () => {
        const store = createMockProcessStore();
        const runner = new ProcessLifecycleRunner(store, '/data-dir', vi.fn());
        await runner.run(makeTask({
            payload: { kind: 'chat', mode: 'ask', prompt: 'Hello', customTitle: 'Original title' },
        }), makeOpts());
        await runner.run(makeTask({
            id: 'follow-up',
            payload: {
                kind: 'chat', mode: 'ask', prompt: 'Continue', processId: 'queue_task-1',
                customTitle: 'Ignored follow-up title',
            },
        }), makeOpts());
        expect((await store.getProcess('queue_task-1'))?.customTitle).toBe('Original title');
    });
});

describe('ProcessLifecycleRunner — selected_skills directive in stored turns', () => {
    let store: ReturnType<typeof createMockProcessStore>;
    let runner: ProcessLifecycleRunner;

    beforeEach(() => {
        vi.clearAllMocks();
        store = createMockProcessStore();
        runner = new ProcessLifecycleRunner(store as any, '/data-dir', vi.fn());
    });

    it('prepends selected_skills directive to the initial turn content when skills are selected', async () => {
        const task = makeTask({
            payload: {
                kind: 'chat',
                prompt: 'Fix the bug',
                workspaceId: 'ws-abc',
                context: { skills: ['impl', 'review'] },
            } as any,
        });
        await runner.run(task, makeOpts());

        const processId = `queue_${task.id}`;
        const proc = await store.getProcess(processId);
        const userTurn = proc?.conversationTurns?.find(t => t.role === 'user');

        expect(userTurn?.content).toContain('<selected_skills>');
        expect(userTurn?.content).toContain('impl, review');
        expect(userTurn?.content).toContain('Fix the bug');
    });

    it('stores directive in fullPrompt but keeps promptPreview to the user text', async () => {
        const task = makeTask({
            payload: {
                kind: 'chat',
                prompt: 'Fix the bug',
                workspaceId: 'ws-abc',
                context: { skills: ['go-deep'] },
            } as any,
        });
        await runner.run(task, makeOpts());

        const processId = `queue_${task.id}`;
        const proc = await store.getProcess(processId);

        expect(proc?.fullPrompt).toContain('<selected_skills>');
        expect(proc?.fullPrompt).toContain('go-deep');
        // The preview feeds title fallbacks, so hidden blocks stay out of it.
        expect(proc?.promptPreview).toBe('Fix the bug');
    });

    it('does not alter turn content when no skills are selected', async () => {
        const task = makeTask({
            payload: {
                kind: 'chat',
                prompt: 'Hello world',
                workspaceId: 'ws-abc',
            } as any,
        });
        await runner.run(task, makeOpts());

        const processId = `queue_${task.id}`;
        const proc = await store.getProcess(processId);
        const userTurn = proc?.conversationTurns?.find(t => t.role === 'user');

        // The ask-mode directive is still disclosed (that block is separate);
        // this pins that no skills directive is added.
        expect(userTurn?.content?.endsWith('Hello world')).toBe(true);
        expect(userTurn?.content).not.toContain('<selected_skills>');
    });

    it('passes original prompt (without directive) to executeByTypeFn', async () => {
        const executeByTypeFn = vi.fn().mockResolvedValue({ response: 'done' });
        const task = makeTask({
            payload: {
                kind: 'chat',
                prompt: 'Fix the bug',
                workspaceId: 'ws-abc',
                context: { skills: ['impl'] },
            } as any,
        });
        await runner.run(task, makeOpts({ executeByTypeFn }));

        const passedPrompt = executeByTypeFn.mock.calls[0][1];
        expect(passedPrompt).toBe('Fix the bug');
        expect(passedPrompt).not.toContain('<selected_skills>');
    });
});

// ============================================================================
// Initial user turn mode/model stamping
// ============================================================================

describe('ProcessLifecycleRunner — initial user turn mode/model stamping', () => {
    let store: ReturnType<typeof createMockProcessStore>;
    let runner: ProcessLifecycleRunner;

    beforeEach(() => {
        vi.clearAllMocks();
        store = createMockProcessStore();
        runner = new ProcessLifecycleRunner(store as any, '/data-dir', vi.fn());
    });

    it('copies payload mode and configured model onto the initial user turn', async () => {
        const task = makeTask({
            config: { model: 'claude-sonnet-4.6' } as any,
            payload: {
                kind: 'chat',
                mode: 'ask',
                prompt: 'Hello world',
                workspaceId: 'ws-abc',
            } as any,
        });

        await runner.run(task, makeOpts());

        const proc = await store.getProcess(`queue_${task.id}`);
        const initialTurn = proc?.conversationTurns?.[0];
        expect(initialTurn?.role).toBe('user');
        expect(initialTurn?.mode).toBe('ask');
        expect(initialTurn?.model).toBe('claude-sonnet-4.6');
    });

    it('normalizes legacy plan mode without adding a model property when no model is configured', async () => {
        const task = makeTask({
            payload: {
                kind: 'chat',
                mode: 'plan',
                prompt: 'Plan this',
                workspaceId: 'ws-abc',
            } as any,
        });

        await runner.run(task, makeOpts());

        const proc = await store.getProcess(`queue_${task.id}`);
        const initialTurn = proc?.conversationTurns?.[0];
        expect(initialTurn?.mode).toBe('ask');
        expect(initialTurn).not.toHaveProperty('model');
    });

    it('copies model without adding a mode property when no mode is provided', async () => {
        const task = makeTask({
            config: { model: 'gpt-5.4' } as any,
        });

        await runner.run(task, makeOpts());

        const proc = await store.getProcess(`queue_${task.id}`);
        const initialTurn = proc?.conversationTurns?.[0];
        expect(initialTurn?.model).toBe('gpt-5.4');
        expect(initialTurn).not.toHaveProperty('mode');
    });

    it('does not stamp a cross-provider model onto a Codex initial user turn or metadata', async () => {
        const task = makeTask({
            config: { model: 'claude-opus-4.8' } as any,
            payload: {
                kind: 'chat',
                prompt: 'Hello codex',
                workspaceId: 'ws-abc',
                provider: 'codex',
            } as any,
        });

        await runner.run(task, makeOpts());

        const proc = await store.getProcess(`queue_${task.id}`);
        const initialTurn = proc?.conversationTurns?.[0];
        expect(initialTurn).not.toHaveProperty('model');
        expect(proc?.metadata?.model).toBeUndefined();
    });

    it('leaves both mode and model absent when neither is provided', async () => {
        const task = makeTask();

        await runner.run(task, makeOpts());

        const proc = await store.getProcess(`queue_${task.id}`);
        const initialTurn = proc?.conversationTurns?.[0];
        expect(initialTurn).not.toHaveProperty('mode');
        expect(initialTurn).not.toHaveProperty('model');
    });
});

// ============================================================================
// Cancellation detection tests
// ============================================================================

describe('ProcessLifecycleRunner — cancellation detection', () => {
    let store: ReturnType<typeof createMockProcessStore>;
    let runner: ProcessLifecycleRunner;

    beforeEach(() => {
        vi.clearAllMocks();
        store = createMockProcessStore();
        runner = new ProcessLifecycleRunner(store as any, '/data-dir', vi.fn());
    });

    it('sets cancelled (not failed) when cancelledTasks contains the task id', async () => {
        const cancelledTasks = new Set<string>();
        const task = makeTask();
        const opts = makeOpts({
            cancelledTasks,
            executeByTypeFn: vi.fn(async () => {
                // Simulate cancellation arriving mid-flight
                cancelledTasks.add(task.id);
                throw new Error('Session aborted');
            }),
        });

        await runner.run(task, opts);

        const processId = `queue_${task.id}`;
        const proc = await store.getProcess(processId);
        expect(proc?.status).toBe('cancelled');
        expect(proc?.error).toBeUndefined();
    });

    it('sets cancelled when process status is cancelling at error time', async () => {
        const task = makeTask();
        const processId = `queue_${task.id}`;

        const opts = makeOpts({
            executeByTypeFn: vi.fn(async () => {
                // Simulate the cancel endpoint setting 'cancelling' mid-flight
                await store.updateProcess(processId, { status: 'cancelling' as any });
                throw new Error('Session aborted');
            }),
        });

        await runner.run(task, opts);

        const proc = await store.getProcess(processId);
        expect(proc?.status).toBe('cancelled');
        expect(proc?.error).toBeUndefined();
    });

    it('sets failed (not cancelled) for normal errors', async () => {
        const task = makeTask();
        const opts = makeOpts({
            executeByTypeFn: vi.fn().mockRejectedValue(new Error('network timeout')),
        });

        await runner.run(task, opts);

        const processId = `queue_${task.id}`;
        const proc = await store.getProcess(processId);
        expect(proc?.status).toBe('failed');
        expect(proc?.error).toBe('network timeout');
    });

    it('emits process complete with cancelled status', async () => {
        const cancelledTasks = new Set<string>();
        const task = makeTask();
        const opts = makeOpts({
            cancelledTasks,
            executeByTypeFn: vi.fn(async () => {
                cancelledTasks.add(task.id);
                throw new Error('Session aborted');
            }),
        });

        await runner.run(task, opts);

        const processId = `queue_${task.id}`;
        expect(store.completions.has(processId)).toBe(true);
        expect(store.completions.get(processId)?.status).toBe('cancelled');
    });

    it('treats success path as cancelled when status is cancelling', async () => {
        const task = makeTask();
        const processId = `queue_${task.id}`;

        const opts = makeOpts({
            executeByTypeFn: vi.fn(async () => {
                // Simulate cancel endpoint setting 'cancelling' just before success
                await store.updateProcess(processId, { status: 'cancelling' as any });
                return { response: 'partial result' };
            }),
        });

        await runner.run(task, opts);

        const proc = await store.getProcess(processId);
        expect(proc?.status).toBe('cancelled');
    });

    it('treats success path as cancelled when cancellation is recorded mid-flight', async () => {
        const cancelledTasks = new Set<string>();
        const task = makeTask();
        const drainFn = vi.fn().mockResolvedValue(undefined);
        const opts = makeOpts({
            cancelledTasks,
            onDrainPendingMessages: drainFn,
            executeByTypeFn: vi.fn(async () => {
                cancelledTasks.add(task.id);
                return { response: 'late result after cancel' };
            }),
        });

        await runner.run(task, opts);

        const processId = `queue_${task.id}`;
        const proc = await store.getProcess(processId);
        expect(proc?.status).toBe('cancelled');
        expect(proc?.error).toBeUndefined();
        expect(proc?.conversationTurns?.[1]).toMatchObject({
            role: 'assistant',
            content: 'late result after cancel',
        });
        expect(drainFn).not.toHaveBeenCalled();
    });
});

describe('ProcessLifecycleRunner — title after a stopped first turn', () => {
    async function flushTimers() {
        for (let i = 0; i < 5; i++) await new Promise(resolve => setTimeout(resolve, 0));
    }

    it('asks for a title when the user stops the chat before any reply', async () => {
        const store = createMockProcessStore();
        const onTitle = vi.fn();
        const runner = new ProcessLifecycleRunner(store as any, '/data-dir', onTitle);
        const cancelledTasks = new Set<string>();
        const task = makeTask();
        await runner.run(task, makeOpts({
            cancelledTasks,
            executeByTypeFn: vi.fn(async () => {
                cancelledTasks.add(task.id);
                throw new Error('Session aborted');
            }),
        }));
        await flushTimers();

        expect((await store.getProcess('queue_task-1'))?.status).toBe('cancelled');
        expect(onTitle).toHaveBeenCalledTimes(1);
        const [processId, turns] = onTitle.mock.calls[0];
        expect(processId).toBe('queue_task-1');
        expect(turns.find((t: any) => t.role === 'user')?.content).toContain('Hello world');
        expect(turns.some((t: any) => t.role === 'assistant' && t.content)).toBe(false);
    });

    it('asks for a title even when the stop route already marked the chat cancelled', async () => {
        const store = createMockProcessStore();
        const onTitle = vi.fn();
        const runner = new ProcessLifecycleRunner(store as any, '/data-dir', onTitle);
        const task = makeTask();
        await runner.run(task, makeOpts({
            executeByTypeFn: vi.fn(async () => {
                await store.updateProcess('queue_task-1', { status: 'cancelled', endTime: new Date() });
                throw new Error('Session aborted');
            }),
        }));
        await flushTimers();

        expect(onTitle).toHaveBeenCalledTimes(1);
        expect(onTitle.mock.calls[0][0]).toBe('queue_task-1');
    });

    it('asks for a title once when a stopped turn returns a partial reply', async () => {
        const store = createMockProcessStore();
        const onTitle = vi.fn();
        const runner = new ProcessLifecycleRunner(store as any, '/data-dir', onTitle);
        const cancelledTasks = new Set<string>();
        const task = makeTask();
        await runner.run(task, makeOpts({
            cancelledTasks,
            executeByTypeFn: vi.fn(async () => {
                cancelledTasks.add(task.id);
                return { response: '' };
            }),
        }));
        await flushTimers();

        expect((await store.getProcess('queue_task-1'))?.status).toBe('cancelled');
        expect(onTitle).toHaveBeenCalledTimes(1);
    });
});

// ============================================================================
// Pending messages drain on task completion
// ============================================================================

describe('ProcessLifecycleRunner — pending messages drain', () => {
    let store: ReturnType<typeof createMockProcessStore>;
    let runner: ProcessLifecycleRunner;

    beforeEach(() => {
        vi.clearAllMocks();
        store = createMockProcessStore();
        runner = new ProcessLifecycleRunner(store as any, '/data-dir', vi.fn());
    });

    it('calls onDrainPendingMessages after successful new task completion', async () => {
        const drainFn = vi.fn().mockResolvedValue(undefined);
        const task = makeTask();
        const opts = makeOpts({ onDrainPendingMessages: drainFn });

        await runner.run(task, opts);

        const processId = `queue_${task.id}`;
        expect(drainFn).toHaveBeenCalledOnce();
        expect(drainFn).toHaveBeenCalledWith(processId, task.id);
    });

    it('calls onDrainPendingMessages after successful follow-up completion', async () => {
        const drainFn = vi.fn().mockResolvedValue(undefined);
        const processId = 'existing-process';
        // Set up a process in the store for the follow-up
        store.processes.set(processId, {
            id: processId,
            type: 'clarification',
            promptPreview: 'test',
            fullPrompt: 'test',
            status: 'running',
            startTime: new Date(),
            conversationTurns: [
                { role: 'user', content: 'initial', timestamp: new Date(), turnIndex: 0, timeline: [] },
                { role: 'assistant', content: 'reply', timestamp: new Date(), turnIndex: 1, timeline: [] },
            ],
        } as any);

        const followUpTask = makeTask({
            id: 'followup-task-1',
            payload: {
                kind: 'chat',
                prompt: 'Follow-up question',
                processId,
                workspaceId: 'ws-abc',
            } as any,
        });

        const opts = makeOpts({ onDrainPendingMessages: drainFn });
        await runner.run(followUpTask, opts);

        expect(drainFn).toHaveBeenCalledOnce();
        expect(drainFn).toHaveBeenCalledWith(processId, followUpTask.id);
    });

    it('passes strict resume session id from follow-up payload', async () => {
        const processId = 'existing-process';
        store.processes.set(processId, {
            id: processId,
            type: 'clarification',
            promptPreview: 'test',
            fullPrompt: 'test',
            status: 'running',
            startTime: new Date(),
            sdkSessionId: 'sess-stopped-turn',
            conversationTurns: [],
        } as any);

        const executeFollowUpFn = vi.fn().mockResolvedValue(undefined);
        const followUpTask = makeTask({
            id: 'followup-strict-resume',
            payload: {
                kind: 'chat',
                prompt: 'continue',
                processId,
                resumeSessionId: 'sess-stopped-turn',
                workspaceId: 'ws-abc',
            } as any,
        });

        await runner.run(followUpTask, makeOpts({ executeFollowUpFn }));

        expect(executeFollowUpFn).toHaveBeenCalledWith(
            processId,
            'continue',
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            'sess-stopped-turn',
            // 12th arg = per-message turn options (no requested provider)
            {},
        );
    });

    it('does not call onDrainPendingMessages when task fails', async () => {
        const drainFn = vi.fn().mockResolvedValue(undefined);
        const task = makeTask();
        const opts = makeOpts({
            onDrainPendingMessages: drainFn,
            executeByTypeFn: vi.fn().mockRejectedValue(new Error('execution error')),
        });

        await runner.run(task, opts);

        expect(drainFn).not.toHaveBeenCalled();
    });

    it('does not call onDrainPendingMessages when task is cancelled', async () => {
        const drainFn = vi.fn().mockResolvedValue(undefined);
        const cancelledTasks = new Set<string>();
        const task = makeTask();
        cancelledTasks.add(task.id);

        const opts = makeOpts({
            onDrainPendingMessages: drainFn,
            cancelledTasks,
        });

        await runner.run(task, opts);

        expect(drainFn).not.toHaveBeenCalled();
    });

    it('does not crash when onDrainPendingMessages throws', async () => {
        const drainFn = vi.fn().mockRejectedValue(new Error('drain failed'));
        const task = makeTask();
        const opts = makeOpts({ onDrainPendingMessages: drainFn });

        const result = await runner.run(task, opts);

        // Task should still succeed despite drain error
        expect(result.success).toBe(true);
        expect(drainFn).toHaveBeenCalledOnce();
    });

    it('works without onDrainPendingMessages callback (backward compat)', async () => {
        const task = makeTask();
        const opts = makeOpts(); // no onDrainPendingMessages

        const result = await runner.run(task, opts);

        expect(result.success).toBe(true);
    });
});

// ============================================================================
// metadata.workspaceId fallback to task.repoId
// ============================================================================

describe('ProcessLifecycleRunner — metadata.workspaceId from task.repoId', () => {
    let store: ReturnType<typeof createMockProcessStore>;
    let runner: ProcessLifecycleRunner;

    beforeEach(() => {
        vi.clearAllMocks();
        store = createMockProcessStore();
        runner = new ProcessLifecycleRunner(store as any, '/data-dir', vi.fn());
    });

    it('uses payload.workspaceId when present (chat task)', async () => {
        const task = makeTask({
            payload: {
                kind: 'chat',
                prompt: 'Hello',
                workspaceId: 'ws-from-payload',
            } as any,
            repoId: 'ws-from-repo',
        });
        await runner.run(task, makeOpts());

        const processId = `queue_${task.id}`;
        const proc = await store.getProcess(processId);
        expect(proc?.metadata?.workspaceId).toBe('ws-from-payload');
    });

    it('falls back to task.repoId for run-script payload (no workspaceId)', async () => {
        const task = makeTask({
            type: 'run-script',
            payload: {
                kind: 'run-script',
                script: 'echo hello',
            } as any,
            repoId: 'ws-scripts',
        });
        await runner.run(task, makeOpts());

        const processId = `queue_${task.id}`;
        const proc = await store.getProcess(processId);
        expect(proc?.metadata?.workspaceId).toBe('ws-scripts');
    });

    it('falls back to task.repoId for run-workflow payload without workspaceId', async () => {
        const task = makeTask({
            type: 'run-workflow',
            payload: {
                kind: 'run-workflow',
                workflowPath: '/wf.yaml',
                workingDirectory: '/tmp',
            } as any,
            repoId: 'ws-workflows',
        });
        await runner.run(task, makeOpts());

        const processId = `queue_${task.id}`;
        const proc = await store.getProcess(processId);
        expect(proc?.metadata?.workspaceId).toBe('ws-workflows');
    });

    it('falls back to task.repoId for memory-promote payload', async () => {
        const task = makeTask({
            type: 'memory-promote',
            payload: {
                kind: 'memory-promote',
                repoId: 'ws-mem',
                sources: ['notes'],
            } as any,
            repoId: 'ws-mem',
        });
        await runner.run(task, makeOpts());

        const processId = `queue_${task.id}`;
        const proc = await store.getProcess(processId);
        expect(proc?.metadata?.workspaceId).toBe('ws-mem');
    });

    it('stores undefined when both payload.workspaceId and task.repoId are absent', async () => {
        const task = makeTask({
            type: 'run-script',
            payload: {
                kind: 'run-script',
                script: 'echo hello',
            } as any,
        });
        delete (task as any).repoId;
        await runner.run(task, makeOpts());

        const processId = `queue_${task.id}`;
        const proc = await store.getProcess(processId);
        expect(proc?.metadata?.workspaceId).toBeUndefined();
    });
});

// ============================================================================
// metadata.planFilePath from payload.context.files
// ============================================================================

describe('ProcessLifecycleRunner — metadata.planFilePath from context.files', () => {
    let store: ReturnType<typeof createMockProcessStore>;
    let runner: ProcessLifecycleRunner;

    beforeEach(() => {
        vi.clearAllMocks();
        store = createMockProcessStore();
        runner = new ProcessLifecycleRunner(store as any, '/data-dir', vi.fn());
    });

    it('copies context.files[0] to metadata.planFilePath for chat tasks', async () => {
        const task = makeTask({
            payload: {
                kind: 'chat',
                prompt: 'Implement this feature',
                workspaceId: 'ws-abc',
                context: { files: ['/home/user/project/feature.plan.md'] },
            } as any,
        });
        await runner.run(task, makeOpts());

        const processId = `queue_${task.id}`;
        const proc = await store.getProcess(processId);
        expect(proc?.metadata?.planFilePath).toBe('/home/user/project/feature.plan.md');
    });

    it('copies Windows-style paths from context.files[0]', async () => {
        const task = makeTask({
            payload: {
                kind: 'chat',
                prompt: 'Fix the bug',
                workspaceId: 'ws-abc',
                context: { files: ['C:\\Users\\dev\\project\\fix.plan.md'] },
            } as any,
        });
        await runner.run(task, makeOpts());

        const processId = `queue_${task.id}`;
        const proc = await store.getProcess(processId);
        expect(proc?.metadata?.planFilePath).toBe('C:\\Users\\dev\\project\\fix.plan.md');
    });

    it('does not record raw instruction text from context.files[0] as planFilePath (schedule targets)', async () => {
        // Scheduled chats enqueue `context.files: [schedule.target]` where the
        // target is prompt text, not a path — it must never become the plan file.
        const task = makeTask({
            payload: {
                kind: 'chat',
                prompt: 'Output folder: ~/.coc/repos/ws-1/tasks\n\nFollow the instruction git pull --rebase.',
                workspaceId: 'ws-abc',
                context: { files: ['git pull --rebase'], scheduleId: 'sch_1' },
            } as any,
        });
        await runner.run(task, makeOpts());

        const processId = `queue_${task.id}`;
        const proc = await store.getProcess(processId);
        expect(proc?.metadata?.planFilePath).toBeUndefined();
    });

    it('does not record multiline prompt text from context.files[0] as planFilePath', async () => {
        const task = makeTask({
            payload: {
                kind: 'chat',
                prompt: 'Run the refactoring skill',
                workspaceId: 'ws-abc',
                context: { files: ['Use the code-refactoring skill to find opportunities\nBefore creating any new plan, review existing plans.'] },
            } as any,
        });
        await runner.run(task, makeOpts());

        const processId = `queue_${task.id}`;
        const proc = await store.getProcess(processId);
        expect(proc?.metadata?.planFilePath).toBeUndefined();
    });

    it('does not record relative file names from context.files[0] as planFilePath', async () => {
        const task = makeTask({
            payload: {
                kind: 'chat',
                prompt: 'Hello',
                workspaceId: 'ws-abc',
                context: { files: ['my-prompt.md'] },
            } as any,
        });
        await runner.run(task, makeOpts());

        const processId = `queue_${task.id}`;
        const proc = await store.getProcess(processId);
        expect(proc?.metadata?.planFilePath).toBeUndefined();
    });

    it('sets planFilePath to undefined when context.files is empty', async () => {
        const task = makeTask({
            payload: {
                kind: 'chat',
                prompt: 'Hello',
                workspaceId: 'ws-abc',
                context: { files: [] },
            } as any,
        });
        await runner.run(task, makeOpts());

        const processId = `queue_${task.id}`;
        const proc = await store.getProcess(processId);
        expect(proc?.metadata?.planFilePath).toBeUndefined();
    });

    it('sets planFilePath to undefined when context is absent', async () => {
        const task = makeTask({
            payload: {
                kind: 'chat',
                prompt: 'Hello',
                workspaceId: 'ws-abc',
            } as any,
        });
        await runner.run(task, makeOpts());

        const processId = `queue_${task.id}`;
        const proc = await store.getProcess(processId);
        expect(proc?.metadata?.planFilePath).toBeUndefined();
    });

    it('sets planFilePath to undefined for non-chat task types', async () => {
        const task = makeTask({
            type: 'run-workflow',
            payload: {
                kind: 'run-workflow',
                workflowPath: '/wf.yaml',
                workingDirectory: '/tmp',
            } as any,
        });
        await runner.run(task, makeOpts());

        const processId = `queue_${task.id}`;
        const proc = await store.getProcess(processId);
        expect(proc?.metadata?.planFilePath).toBeUndefined();
    });

    it('uses only the first file from context.files', async () => {
        const task = makeTask({
            payload: {
                kind: 'chat',
                prompt: 'Multi-file context',
                workspaceId: 'ws-abc',
                context: { files: ['/first/plan.md', '/second/extra.md', '/third/notes.md'] },
            } as any,
        });
        await runner.run(task, makeOpts());

        const processId = `queue_${task.id}`;
        const proc = await store.getProcess(processId);
        expect(proc?.metadata?.planFilePath).toBe('/first/plan.md');
    });
});

// ============================================================================
// asPlanFilePath — path-shape guard for context.files[0]
// ============================================================================

describe('asPlanFilePath', () => {
    it('accepts absolute POSIX paths', () => {
        expect(asPlanFilePath('/home/user/feature.plan.md')).toBe('/home/user/feature.plan.md');
    });

    it('accepts Windows drive paths (both separators)', () => {
        expect(asPlanFilePath('C:\\Users\\dev\\fix.plan.md')).toBe('C:\\Users\\dev\\fix.plan.md');
        expect(asPlanFilePath('D:/projects/plan.md')).toBe('D:/projects/plan.md');
    });

    it('rejects instruction text, relative names, and non-strings', () => {
        expect(asPlanFilePath('git pull --rebase')).toBeUndefined();
        expect(asPlanFilePath('Use the code-refactoring skill to find opportunities\nreview existing plans')).toBeUndefined();
        expect(asPlanFilePath('my-prompt.md')).toBeUndefined();
        expect(asPlanFilePath('./relative/plan.md')).toBeUndefined();
        expect(asPlanFilePath('')).toBeUndefined();
        expect(asPlanFilePath(undefined)).toBeUndefined();
        expect(asPlanFilePath(42)).toBeUndefined();
    });
});

// ============================================================================
// parentProcessId from payload.context.spawnedFromProcessId (AC-01)
// ============================================================================

describe('ProcessLifecycleRunner — parentProcessId from context.spawnedFromProcessId', () => {
    let store: ReturnType<typeof createMockProcessStore>;
    let runner: ProcessLifecycleRunner;

    beforeEach(() => {
        vi.clearAllMocks();
        store = createMockProcessStore();
        runner = new ProcessLifecycleRunner(store as any, '/data-dir', vi.fn());
    });

    it('sets top-level parentProcessId from a send_to_conversation spawn link', async () => {
        const task = makeTask({
            payload: {
                kind: 'chat',
                prompt: 'Spawned work',
                workspaceId: 'ws-abc',
                context: { spawnedFromProcessId: 'queue_caller' },
            } as any,
        });
        await runner.run(task, makeOpts());

        const proc = await store.getProcess(`queue_${task.id}`);
        expect(proc?.parentProcessId).toBe('queue_caller');
        // The link must live at the top level, not buried in metadata.
        expect((proc?.metadata as any)?.spawnedFromProcessId).toBeUndefined();
        expect((proc?.metadata as any)?.parentProcessId).toBeUndefined();
    });

    it('shows the first message as sent by the spawning chat', async () => {
        await store.addProcess({ id: 'queue_orch', type: 'chat', promptPreview: 'Plan', fullPrompt: 'Plan', status: 'running',
            startTime: new Date(), customTitle: 'Project chat', metadata: { type: 'chat', workspaceId: 'ws-proj', orchestrator: true } } as any);
        const task = makeTask({
            payload: { kind: 'chat', prompt: 'Do the work', workspaceId: 'ws-abc', context: { spawnedFromProcessId: 'queue_orch' } } as any,
        });
        await runner.run(task, makeOpts());
        const proc = await store.getProcess(`queue_${task.id}`);
        expect(proc?.conversationTurns?.[0]?.turnSource).toEqual({
            source: 'chat', chatId: 'queue_orch', workspaceId: 'ws-proj', title: 'Project chat', role: 'orchestrator' });
    });

    it('stores only the spawning chat\'s own text, without the mode or style blocks', async () => {
        await store.addProcess({ id: 'queue_orch', type: 'chat', promptPreview: 'Plan', fullPrompt: 'Plan', status: 'running',
            startTime: new Date(), metadata: { type: 'chat', workspaceId: 'ws-proj', orchestrator: true } } as any);
        const task = makeTask({
            payload: { kind: 'chat', mode: 'ask', prompt: 'Look into it', workspaceId: 'ws-abc', context: { spawnedFromProcessId: 'queue_orch' } } as any,
        });
        await runner.run(task, makeOpts());
        const proc = await store.getProcess(`queue_${task.id}`);
        expect(proc?.conversationTurns?.[0]?.content).toBe('Look into it');
    });

    it('takes a display-only sender for a thread in a local sandbox, without a parent link', async () => {
        const relayFrom = { source: 'chat', chatId: 'queue_orch', workspaceId: 'ws-proj', title: 'Shop', role: 'orchestrator' };
        const task = makeTask({
            payload: { kind: 'chat', prompt: 'Fix it', workspaceId: 'ws-abc', context: { relayFrom } } as any,
        });
        await runner.run(task, makeOpts());
        const proc = await store.getProcess(`queue_${task.id}`);
        expect(proc?.conversationTurns?.[0]?.turnSource).toEqual(relayFrom);
        expect(proc?.conversationTurns?.[0]?.content).toBe('Fix it');
        expect(proc?.parentProcessId).toBeUndefined();
    });

    it('leaves the first message unattributed when the spawning chat is not here', async () => {
        const task = makeTask({
            payload: { kind: 'chat', prompt: 'Do the work', workspaceId: 'ws-abc', context: { spawnedFromProcessId: 'queue_missing' } } as any,
        });
        await runner.run(task, makeOpts());
        const proc = await store.getProcess(`queue_${task.id}`);
        expect(proc?.conversationTurns?.[0]?.turnSource).toBeUndefined();
    });

    it('records a valid messaging origin on metadata and drops a malformed one', async () => {
        const origin = { connector: 'teams', chatKey: 'team\u0000channel', threadId: 'dispatcher-root' };
        const task = makeTask({
            payload: { kind: 'chat', prompt: 'Job', workspaceId: 'ws-abc', context: { messagingOrigin: origin } } as any,
        });
        await runner.run(task, makeOpts());
        expect((await store.getProcess(`queue_${task.id}`))?.metadata?.messagingOrigin).toEqual(origin);

        const bad = makeTask({
            payload: { kind: 'chat', prompt: 'Job', workspaceId: 'ws-abc', context: { messagingOrigin: { connector: 'sms', chatKey: 'x' } } } as any,
        });
        await runner.run(bad, makeOpts());
        expect((await store.getProcess(`queue_${bad.id}`))?.metadata?.messagingOrigin).toBeUndefined();
    });

    it('keeps private desktop origin pins out of process-wide metadata', async () => {
        const route = { connector: 'teams', chatKey: 'captured-channel', threadId: 'captured-thread' };
        const task = makeTask({
            payload: { kind: 'chat', prompt: 'Job', workspaceId: 'ws-abc', context: {
                messagingOrigin: { ...route, desktopMirror: {
                    workspaceId: 'parent-workspace', processId: 'parent', requestId: 'desktop-request', bindingId: 'opaque-binding',
                } },
            } } as any,
        });
        await runner.run(task, makeOpts());
        expect((await store.getProcess(`queue_${task.id}`))?.metadata?.messagingOrigin).toEqual(route);
    });

    it('getAllProcesses({ parentProcessId }) returns the spawned child', async () => {
        const task = makeTask({
            payload: {
                kind: 'chat',
                prompt: 'Spawned work',
                workspaceId: 'ws-abc',
                context: { spawnedFromProcessId: 'queue_caller' },
            } as any,
        });
        await runner.run(task, makeOpts());

        const children = await store.getAllProcesses({ parentProcessId: 'queue_caller' });
        expect(children.map(p => p.id)).toContain(`queue_${task.id}`);
    });

    it('leaves parentProcessId undefined when there is no spawn link', async () => {
        const task = makeTask({
            payload: {
                kind: 'chat',
                prompt: 'Top-level chat',
                workspaceId: 'ws-abc',
            } as any,
        });
        await runner.run(task, makeOpts());

        const proc = await store.getProcess(`queue_${task.id}`);
        expect(proc?.parentProcessId).toBeUndefined();
    });

    it('does not set parentProcessId for non-chat task types', async () => {
        const task = makeTask({
            type: 'run-workflow',
            payload: {
                kind: 'run-workflow',
                workflowPath: '/wf.yaml',
                workingDirectory: '/tmp',
            } as any,
        });
        await runner.run(task, makeOpts());

        const proc = await store.getProcess(`queue_${task.id}`);
        expect(proc?.parentProcessId).toBeUndefined();
    });
});

// ============================================================================
// metadata.notePath / noteTitle from payload.context.noteChat
// ============================================================================

describe('ProcessLifecycleRunner — metadata.notePath from context.noteChat', () => {
    let store: ReturnType<typeof createMockProcessStore>;
    let runner: ProcessLifecycleRunner;

    beforeEach(() => {
        vi.clearAllMocks();
        store = createMockProcessStore();
        runner = new ProcessLifecycleRunner(store as any, '/data-dir', vi.fn());
    });

    it('copies noteChat.notePath and noteTitle to metadata for note-chat tasks', async () => {
        const task = makeTask({
            payload: {
                kind: 'chat',
                prompt: 'Update the note',
                workspaceId: 'ws-abc',
                context: {
                    noteChat: {
                        notePath: 'my-note.md',
                        noteTitle: 'My Note',
                    },
                },
            } as any,
        });
        await runner.run(task, makeOpts());

        const processId = `queue_${task.id}`;
        const proc = await store.getProcess(processId);
        expect(proc?.metadata?.notePath).toBe('my-note.md');
        expect(proc?.metadata?.noteTitle).toBe('My Note');
    });

    it('sets notePath without noteTitle when noteTitle is absent', async () => {
        const task = makeTask({
            payload: {
                kind: 'chat',
                prompt: 'Edit note',
                workspaceId: 'ws-abc',
                context: {
                    noteChat: {
                        notePath: 'untitled.md',
                    },
                },
            } as any,
        });
        await runner.run(task, makeOpts());

        const processId = `queue_${task.id}`;
        const proc = await store.getProcess(processId);
        expect(proc?.metadata?.notePath).toBe('untitled.md');
        expect(proc?.metadata?.noteTitle).toBeUndefined();
    });

    it('sets notePath and noteTitle to undefined when context has no noteChat', async () => {
        const task = makeTask({
            payload: {
                kind: 'chat',
                prompt: 'Hello',
                workspaceId: 'ws-abc',
            } as any,
        });
        await runner.run(task, makeOpts());

        const processId = `queue_${task.id}`;
        const proc = await store.getProcess(processId);
        expect(proc?.metadata?.notePath).toBeUndefined();
        expect(proc?.metadata?.noteTitle).toBeUndefined();
    });

    it('sets notePath and noteTitle to undefined for non-chat task types', async () => {
        const task = makeTask({
            type: 'run-workflow',
            payload: {
                kind: 'run-workflow',
                workflowPath: '/wf.yaml',
                workingDirectory: '/tmp',
            } as any,
        });
        await runner.run(task, makeOpts());

        const processId = `queue_${task.id}`;
        const proc = await store.getProcess(processId);
        expect(proc?.metadata?.notePath).toBeUndefined();
        expect(proc?.metadata?.noteTitle).toBeUndefined();
    });

    it('copies inherited Lens Chat mode context to process metadata for note-producing tasks', async () => {
        const task = makeTask({
            payload: {
                kind: 'chat',
                prompt: 'Update the note',
                workspaceId: 'ws-abc',
                context: {
                    noteChat: { notePath: 'my-note.md' },
                    lensChat: { inherited: true, source: 'features.commitChatLens' },
                },
            } as any,
        });
        await runner.run(task, makeOpts());

        const processId = `queue_${task.id}`;
        const proc = await store.getProcess(processId);
        expect(proc?.metadata?.lensChat).toEqual({
            inherited: true,
            source: 'features.commitChatLens',
        });
    });
});

// ============================================================================
// Title generation gating by task type
// ============================================================================

describe('ProcessLifecycleRunner — title generation gating', () => {
    let store: ReturnType<typeof createMockProcessStore>;
    let onGenerateTitle: ReturnType<typeof vi.fn>;
    let runner: ProcessLifecycleRunner;

    beforeEach(() => {
        vi.clearAllMocks();
        vi.useFakeTimers();
        store = createMockProcessStore();
        onGenerateTitle = vi.fn();
        runner = new ProcessLifecycleRunner(store as any, '/data-dir', onGenerateTitle);
    });

    afterEach(() => {
        vi.useRealTimers();
    });

    it('does NOT call onGenerateTitle for run-script tasks', async () => {
        const task = makeTask({
            type: 'run-script',
            displayName: undefined as any,
            payload: { kind: 'run-script', script: 'npm test' } as any,
        });
        await runner.run(task, makeOpts());
        vi.runAllTimers();
        expect(onGenerateTitle).not.toHaveBeenCalled();
    });

    it('calls onGenerateTitle for chat tasks', async () => {
        const task = makeTask();
        await runner.run(task, makeOpts());
        expect(onGenerateTitle).not.toHaveBeenCalled(); // not yet — still in setTimeout
        vi.runAllTimers();
        expect(onGenerateTitle).toHaveBeenCalledOnce();
    });

    it('sets deterministic title from first script line for run-script tasks', async () => {
        const task = makeTask({
            type: 'run-script',
            displayName: undefined as any,
            payload: { kind: 'run-script', script: '# comment\nnpm install\nnpm test' } as any,
        });
        await runner.run(task, makeOpts());
        vi.runAllTimers();
        // Flush async IIFE microtasks
        await Promise.resolve();
        await Promise.resolve();

        const processId = `queue_${task.id}`;
        const proc = await store.getProcess(processId);
        expect(proc?.title).toBe('npm install');
    });

    it('uses task.displayName as title when set for run-script tasks', async () => {
        const task = makeTask({
            type: 'run-script',
            displayName: 'Nightly build',
            payload: { kind: 'run-script', script: 'npm run build' } as any,
        });
        await runner.run(task, makeOpts());
        vi.runAllTimers();
        await Promise.resolve();
        await Promise.resolve();

        const processId = `queue_${task.id}`;
        const proc = await store.getProcess(processId);
        expect(proc?.title).toBe('Nightly build');
    });

    it('does not overwrite an existing title for run-script tasks', async () => {
        const task = makeTask({
            type: 'run-script',
            displayName: undefined as any,
            payload: { kind: 'run-script', script: 'echo hello' } as any,
        });
        const processId = `queue_${task.id}`;
        // Intercept addProcess to inject an existing title, simulating a re-run
        // after the title was already set by a previous execution.
        const origAddProcess = store.addProcess as ReturnType<typeof vi.fn>;
        store.addProcess = vi.fn(async (proc: any) => {
            await origAddProcess(proc);
            const created = store.processes.get(proc.id);
            if (created) {
                store.processes.set(proc.id, { ...created, title: 'existing title' });
            }
        }) as any;

        await runner.run(task, makeOpts());
        vi.runAllTimers();
        await Promise.resolve();
        await Promise.resolve();

        const proc = await store.getProcess(processId);
        expect(proc?.title).toBe('existing title');
    });
});

// ============================================================================
// Ralph auto-loop: onRalphNext callback
// ============================================================================

describe('ProcessLifecycleRunner — ralph onRalphNext callback', () => {
    let store: ReturnType<typeof createMockProcessStore>;
    let runner: ProcessLifecycleRunner;

    beforeEach(() => {
        vi.clearAllMocks();
        store = createMockProcessStore();
        runner = new ProcessLifecycleRunner(store as any, '/data-dir', vi.fn());
    });

    function makeRalphTask(ralphCtx?: Record<string, unknown>): QueuedTask {
        return makeTask({
            payload: {
                kind: 'chat',
                mode: 'ralph',
                prompt: 'Continue toward the goal',
                workspaceId: 'ws-ralph',
                context: ralphCtx ? { ralph: ralphCtx } : undefined,
            } as any,
        });
    }

    it('calls onRalphNext after a ralph task completes successfully', async () => {
        const onRalphNext = vi.fn();
        const task = makeRalphTask({ originalGoal: 'Build a REST API', currentIteration: 1 });

        await runner.run(task, makeOpts({
            executeByTypeFn: vi.fn().mockResolvedValue({ response: 'Done\nRALPH_PROGRESS:\nAuth done\nRALPH_NEXT' }),
            onRalphNext,
        }));

        expect(onRalphNext).toHaveBeenCalledOnce();
        const [calledProcessId, calledTask, calledResponse] = onRalphNext.mock.calls[0];
        expect(calledProcessId).toBe(`queue_${task.id}`);
        expect(calledTask).toBe(task);
        expect(calledResponse).toContain('RALPH_NEXT');
    });

    it('does not call onRalphNext for non-ralph tasks', async () => {
        const onRalphNext = vi.fn();
        const task = makeTask({
            payload: { kind: 'chat', mode: 'ask', prompt: 'Hello', workspaceId: 'ws' } as any,
        });

        await runner.run(task, makeOpts({
            executeByTypeFn: vi.fn().mockResolvedValue({ response: 'Some response RALPH_NEXT' }),
            onRalphNext,
        }));

        expect(onRalphNext).not.toHaveBeenCalled();
    });

    it('does not call onRalphNext when task fails', async () => {
        const onRalphNext = vi.fn();
        const task = makeRalphTask({ originalGoal: 'Build a REST API' });

        await runner.run(task, makeOpts({
            executeByTypeFn: vi.fn().mockRejectedValue(new Error('execution error')),
            onRalphNext,
        }));

        expect(onRalphNext).not.toHaveBeenCalled();
    });

    it('does not crash when onRalphNext callback throws', async () => {
        const onRalphNext = vi.fn().mockImplementation(() => { throw new Error('enqueue failed'); });
        const task = makeRalphTask({ originalGoal: 'Build a REST API' });

        const result = await runner.run(task, makeOpts({
            executeByTypeFn: vi.fn().mockResolvedValue({ response: 'RALPH_NEXT' }),
            onRalphNext,
        }));

        expect(result.success).toBe(true);
        expect(onRalphNext).toHaveBeenCalledOnce();
    });

    it('awaits asynchronous onRalphNext bookkeeping before completing the queue task', async () => {
        let release!: () => void;
        const blocker = new Promise<void>(resolve => { release = resolve; });
        let callbackFinished = false;
        const onRalphNext = vi.fn(async () => {
            await blocker;
            callbackFinished = true;
        });
        const task = makeRalphTask({ originalGoal: 'Build a REST API' });

        const runPromise = runner.run(task, makeOpts({
            executeByTypeFn: vi.fn().mockResolvedValue({ response: 'RALPH_NEXT' }),
            onRalphNext,
        }));

        const start = Date.now();
        while (onRalphNext.mock.calls.length === 0) {
            if (Date.now() - start > 1000) {
                throw new Error('Timed out waiting for onRalphNext');
            }
            await new Promise(resolve => setTimeout(resolve, 0));
        }
        expect(onRalphNext).toHaveBeenCalledOnce();
        expect(callbackFinished).toBe(false);

        release();
        const result = await runPromise;
        expect(result.success).toBe(true);
        expect(callbackFinished).toBe(true);
    });

    it('works without onRalphNext callback (backward compat)', async () => {
        const task = makeRalphTask({ originalGoal: 'Build a REST API' });

        const result = await runner.run(task, makeOpts({
            executeByTypeFn: vi.fn().mockResolvedValue({ response: 'RALPH_NEXT' }),
            // no onRalphNext
        }));

        expect(result.success).toBe(true);
    });
});

// ============================================================================
// Partial conversation turn persistence on error / timeout
// ============================================================================

/**
 * Subclass that exposes the protected streaming state so tests can seed
 * the buffers used by the error-recovery path. Mirrors what the
 * real streaming pipeline does on every chunk.
 */
class TestableRunner extends ProcessLifecycleRunner {
    public seedSession(
        processId: string,
        outputBuffer: string,
        timeline: import('@plusplusoneplusplus/forge').TimelineItem[] = [],
    ): void {
        const session = (this as any).getOrCreateStreamingState(processId);
        session.outputBuffer = outputBuffer;
        session.timelineBuffer = timeline;
    }
}

describe('ProcessLifecycleRunner — partial conversation turn on error', () => {
    let store: ReturnType<typeof createMockProcessStore>;
    let runner: TestableRunner;

    beforeEach(() => {
        vi.clearAllMocks();
        store = createMockProcessStore();
        runner = new TestableRunner(store as any, '/data-dir', vi.fn());
    });

    it('persists accumulated outputBuffer as an assistant turn when executeByType throws', async () => {
        const task = makeTask();
        const processId = `queue_${task.id}`;
        const opts = makeOpts({
            executeByTypeFn: vi.fn(async () => {
                runner.seedSession(processId, 'Partial assistant response before timeout');
                throw new Error('Session timed out after 3600 seconds');
            }),
        });

        await runner.run(task, opts);

        const proc = await store.getProcess(processId);
        expect(proc?.status).toBe('failed');
        expect(proc?.error).toBe('Session timed out after 3600 seconds');

        const turns = proc?.conversationTurns ?? [];
        const assistantTurn = turns.find(t => t.role === 'assistant');
        expect(assistantTurn).toBeDefined();
        expect(assistantTurn?.content).toBe('Partial assistant response before timeout');
        expect(assistantTurn?.streaming).toBeFalsy();
    });

    it('persists accumulated timeline as part of the assistant turn', async () => {
        const task = makeTask();
        const processId = `queue_${task.id}`;
        const timeline = [
            { type: 'tool-complete' as const, timestamp: new Date(), toolCall: { id: 't1', name: 'view', status: 'completed' as const, startTime: new Date(), endTime: new Date(), args: { path: 'x' } } },
        ];
        const opts = makeOpts({
            executeByTypeFn: vi.fn(async () => {
                runner.seedSession(processId, '', timeline);
                throw new Error('timeout');
            }),
        });

        await runner.run(task, opts);

        const proc = await store.getProcess(processId);
        const assistantTurn = proc?.conversationTurns?.find(t => t.role === 'assistant');
        expect(assistantTurn).toBeDefined();
        expect(assistantTurn?.timeline).toHaveLength(1);
        expect(assistantTurn?.timeline?.[0].type).toBe('tool-complete');
    });

    it('falls back to status-only update when nothing was accumulated', async () => {
        const task = makeTask();
        const opts = makeOpts({
            executeByTypeFn: vi.fn().mockRejectedValue(new Error('immediate failure')),
        });

        await runner.run(task, opts);

        const proc = await store.getProcess(`queue_${task.id}`);
        expect(proc?.status).toBe('failed');
        expect(proc?.error).toBe('immediate failure');
        const turns = proc?.conversationTurns ?? [];
        expect(turns.find(t => t.role === 'assistant')).toBeUndefined();
    });

    it('marks status as cancelled (no error message) when cancellation triggered the error', async () => {
        const cancelledTasks = new Set<string>();
        const task = makeTask();
        const processId = `queue_${task.id}`;
        const opts = makeOpts({
            cancelledTasks,
            executeByTypeFn: vi.fn(async () => {
                runner.seedSession(processId, 'Some partial response');
                cancelledTasks.add(task.id);
                throw new Error('Aborted');
            }),
        });

        await runner.run(task, opts);

        const proc = await store.getProcess(processId);
        expect(proc?.status).toBe('cancelled');
        expect(proc?.error).toBeUndefined();
        const assistantTurn = proc?.conversationTurns?.find(t => t.role === 'assistant');
        expect(assistantTurn?.content).toBe('Some partial response');
    });

    it('replaces orphaned streaming turn (does not duplicate) via filterStreaming', async () => {
        const task = makeTask();
        const processId = `queue_${task.id}`;
        const opts = makeOpts({
            executeByTypeFn: vi.fn(async () => {
                await store.upsertStreamingTurn(processId, 'old streaming content', true, []);
                runner.seedSession(processId, 'final partial content');
                throw new Error('timeout');
            }),
        });

        await runner.run(task, opts);

        const proc = await store.getProcess(processId);
        const assistantTurns = (proc?.conversationTurns ?? []).filter(t => t.role === 'assistant');
        expect(assistantTurns).toHaveLength(1);
        expect(assistantTurns[0].content).toBe('final partial content');
        expect(assistantTurns[0].streaming).toBeFalsy();
    });

    it('emits process-complete event even on error path', async () => {
        const task = makeTask();
        const processId = `queue_${task.id}`;
        const opts = makeOpts({
            executeByTypeFn: vi.fn(async () => {
                runner.seedSession(processId, 'partial');
                throw new Error('timeout');
            }),
        });

        await runner.run(task, opts);

        expect(store.completions.has(processId)).toBe(true);
        expect(store.completions.get(processId)?.status).toBe('failed');
    });

    it('does not write a duplicate assistant turn on the happy path', async () => {
        const task = makeTask();
        const processId = `queue_${task.id}`;
        await runner.run(task, makeOpts({
            executeByTypeFn: vi.fn().mockResolvedValue({ response: 'final answer' }),
        }));

        const proc = await store.getProcess(processId);
        const assistantTurns = (proc?.conversationTurns ?? []).filter(t => t.role === 'assistant');
        expect(assistantTurns).toHaveLength(1);
        expect(assistantTurns[0].content).toBe('final answer');
    });

    it('still finalizes process status when appendConversationTurn itself throws', async () => {
        const task = makeTask();
        const processId = `queue_${task.id}`;

        const originalAppend = store.appendConversationTurn as any;
        (store.appendConversationTurn as any) = vi.fn()
            .mockRejectedValueOnce(new Error('store unavailable'))
            .mockImplementation(originalAppend);

        const opts = makeOpts({
            executeByTypeFn: vi.fn(async () => {
                runner.seedSession(processId, 'partial content');
                throw new Error('timeout');
            }),
        });

        await runner.run(task, opts);

        const proc = await store.getProcess(processId);
        expect(proc?.status).toBe('failed');
        expect(proc?.error).toBe('timeout');
    });
});

// ============================================================================
// Follow-up lifecycle status ordering
// ============================================================================

describe('ProcessLifecycleRunner — follow-up lifecycle status ordering', () => {
    let store: ReturnType<typeof createMockProcessStore>;
    let runner: ProcessLifecycleRunner;

    beforeEach(() => {
        vi.clearAllMocks();
        store = createMockProcessStore();
        runner = new ProcessLifecycleRunner(store as any, '/data-dir', vi.fn());
    });

    it.each(['failed', 'cancelled'] as const)('propagates persisted %s before draining a later request', async status => {
        const processId = 'queue_existing';
        await store.addProcess({
            id: processId, type: 'chat', status: 'completed', startTime: new Date(), promptPreview: 'initial',
            metadata: { workspaceId: 'ws-abc' },
        });
        const reason = status === 'failed' ? 'Provider usage limit reached' : 'Task cancelled';
        const hook = vi.fn();
        const cron = vi.fn();
        const trigger = vi.fn();
        const drain = vi.fn(async () => { await store.updateProcess(processId, { status: 'completed', error: undefined }); });
        const task = makeTask({ payload: {
            kind: 'chat', processId, prompt: 'Follow-up', workspaceId: 'ws-abc',
            context: { source: 'trigger', triggerId: 'trigger', cronId: 'cron' },
        } });
        const result = await runner.run(task, makeOpts({
            executeFollowUpFn: async () => { await store.updateProcess(processId, { status, error: reason }); },
            onResponseCompleted: hook, onDrainPendingMessages: drain,
            onCronTickComplete: cron, onTriggerActionComplete: trigger,
        }));
        expect(result).toMatchObject({ success: false, error: new Error(reason) });
        expect(drain).toHaveBeenCalledOnce();
        expect(hook).not.toHaveBeenCalled();
        expect(trigger).toHaveBeenCalledWith('trigger', false);
        expect(cron).not.toHaveBeenCalled();
    });

    it.each(['teams', 'whatsapp'])('persists a queued %s image turn once before execution, including after retry', async platform => {
        const processId = 'queue_existing';
        store.processes.set(processId, {
            id: processId, type: 'clarification', status: 'completed',
            promptPreview: 'initial', fullPrompt: 'initial', startTime: new Date(),
            metadata: { workspaceId: 'ws-abc' },
            conversationTurns: [
                { role: 'user', content: 'initial', turnIndex: 0, timestamp: new Date(), timeline: [] },
                { role: 'assistant', content: 'previous answer', turnIndex: 1, timestamp: new Date(), timeline: [] },
            ],
        } as any);
        const task = makeTask({
            id: `${platform}-follow-up`,
            processId,
            payload: { kind: 'chat', prompt: 'new request', processId, workspaceId: 'ws-abc',
                relayRequestId: 'opaque-request', images: ['data:image/png;base64,iVBORw0KGgoBAgM='],
                attachments: [{ type: 'file', path: path.join(process.cwd(), 'incoming-image.png') }] },
        });
        const executeFollowUpFn = vi.fn().mockResolvedValue(undefined);
        await runner.run(task, makeOpts({ executeFollowUpFn }));
        expect((await store.getProcess(processId))?.conversationTurns?.filter(turn => turn.relayRequestId === 'opaque-request'))
            .toEqual([expect.objectContaining({ role: 'user', content: 'new request', turnIndex: 2,
                images: ['data:image/png;base64,iVBORw0KGgoBAgM='] })]);
        expect(executeFollowUpFn.mock.calls[0][2]).toEqual(task.payload.attachments);
        expect(executeFollowUpFn.mock.calls[0][5]).toEqual(task.payload.images);
        expect(executeFollowUpFn.mock.calls[0][11]).toMatchObject({ userTurnPersisted: true, historyCutoffTurnIndex: 2 });

        await runner.run(task, makeOpts({ executeFollowUpFn }));
        expect((await store.getProcess(processId))?.conversationTurns?.filter(turn => turn.relayRequestId === 'opaque-request'))
            .toHaveLength(1);
        expect(executeFollowUpFn.mock.calls[1][11]).toMatchObject({ userTurnPersisted: true, historyCutoffTurnIndex: 2 });
    });

    it('does not execute a receipt-backed follow-up when its user turn cannot be persisted', async () => {
        const processId = 'queue_missing-turn';
        store.processes.set(processId, {
            id: processId, type: 'chat', status: 'completed', startTime: new Date(), promptPreview: 'initial',
        });
        vi.mocked(store.appendConversationTurn).mockResolvedValueOnce(undefined);
        const executeFollowUpFn = vi.fn();
        const task = makeTask({ processId, payload: {
            kind: 'chat', processId, prompt: 'Repair CI', relayRequestId: 'ci-delivery',
            context: { source: 'trigger', triggerId: 'ci-monitor', deliveryId: 'ci-delivery' },
        } });
        const result = await runner.run(task, makeOpts({ executeFollowUpFn }));
        expect(result.success).toBe(false);
        expect(result.error?.message).toBe('Follow-up user turn could not be persisted');
        expect(executeFollowUpFn).not.toHaveBeenCalled();
    });

    it('marks the target process as running BEFORE invoking executeFollowUpFn', async () => {
        const processId = 'existing-process';
        store.processes.set(processId, {
            id: processId,
            type: 'clarification',
            promptPreview: 'test',
            fullPrompt: 'test',
            status: 'completed',
            startTime: new Date(),
            conversationTurns: [
                { role: 'user', content: 'initial', timestamp: new Date(), turnIndex: 0, timeline: [] },
                { role: 'assistant', content: 'reply', timestamp: new Date(), turnIndex: 1, timeline: [] },
            ],
        } as any);

        const callOrder: string[] = [];
        (store.updateProcess as any).mockImplementation(async (id: string, updates: any) => {
            if (updates?.status === 'running' && id === processId) {
                callOrder.push('updateProcess:running');
            }
            const existing = store.processes.get(id);
            if (existing) { store.processes.set(id, { ...existing, ...updates }); }
        });
        const executeFollowUpFn = vi.fn(async () => {
            callOrder.push('executeFollowUpFn');
        });

        const followUpTask = makeTask({
            id: 'followup-task-1',
            payload: {
                kind: 'chat',
                prompt: 'Follow-up question',
                processId,
                workspaceId: 'ws-abc',
            } as any,
        });

        const result = await runner.run(followUpTask, makeOpts({ executeFollowUpFn }));

        expect(result.success).toBe(true);
        expect(executeFollowUpFn).toHaveBeenCalledOnce();
        expect(callOrder.indexOf('updateProcess:running')).toBeGreaterThanOrEqual(0);
        expect(callOrder.indexOf('updateProcess:running'))
            .toBeLessThan(callOrder.indexOf('executeFollowUpFn'));
    });

    it('fails the task fail-loud if the pre-execution status update throws', async () => {
        const processId = 'existing-process';
        store.processes.set(processId, {
            id: processId,
            type: 'clarification',
            promptPreview: 'test',
            fullPrompt: 'test',
            status: 'completed',
            startTime: new Date(),
            conversationTurns: [],
        } as any);

        (store.updateProcess as any).mockRejectedValueOnce(new Error('db down'));
        const executeFollowUpFn = vi.fn().mockResolvedValue(undefined);

        const followUpTask = makeTask({
            id: 'followup-task-2',
            payload: {
                kind: 'chat',
                prompt: 'Follow-up',
                processId,
                workspaceId: 'ws-abc',
            } as any,
        });

        const result = await runner.run(followUpTask, makeOpts({ executeFollowUpFn }));

        expect(result.success).toBe(false);
        expect(result.error?.message).toBe('db down');
        expect(executeFollowUpFn).not.toHaveBeenCalled();
    });
});

// ============================================================================
// Provider attribution (AC-09)
// ============================================================================

describe('ProcessLifecycleRunner — provider attribution', () => {
    let store: ReturnType<typeof createMockProcessStore>;

    beforeEach(() => {
        vi.clearAllMocks();
        store = createMockProcessStore();
    });

    it('defaults metadata.provider to "copilot" when no provider is specified', async () => {
        const runner = new ProcessLifecycleRunner(store as any, '/data-dir', vi.fn());
        const task = makeTask();
        await runner.run(task, makeOpts());

        const proc = await store.getProcess(`queue_${task.id}`);
        expect(proc?.metadata?.provider).toBe('copilot');
    });

    it('sets metadata.provider to "copilot" when explicitly constructed with copilot', async () => {
        const runner = new ProcessLifecycleRunner(store as any, '/data-dir', vi.fn(), 'copilot');
        const task = makeTask();
        await runner.run(task, makeOpts());

        const proc = await store.getProcess(`queue_${task.id}`);
        expect(proc?.metadata?.provider).toBe('copilot');
    });

    it('sets metadata.provider to "codex" when constructed with codex provider', async () => {
        const runner = new ProcessLifecycleRunner(store as any, '/data-dir', vi.fn(), 'codex');
        const task = makeTask();
        await runner.run(task, makeOpts());

        const proc = await store.getProcess(`queue_${task.id}`);
        expect(proc?.metadata?.provider).toBe('codex');
    });

    it('records codex provider for run-script tasks too', async () => {
        const runner = new ProcessLifecycleRunner(store as any, '/data-dir', vi.fn(), 'codex');
        const task = makeTask({
            type: 'run-script',
            displayName: 'npm test',
            payload: { kind: 'run-script', script: 'npm test' } as any,
        });
        await runner.run(task, makeOpts());

        const proc = await store.getProcess(`queue_${task.id}`);
        expect(proc?.metadata?.provider).toBe('codex');
    });

    it('uses payload.provider over runner-level provider when payload.provider is set', async () => {
        // Runner is constructed with copilot but payload explicitly requests codex.
        const runner = new ProcessLifecycleRunner(store as any, '/data-dir', vi.fn(), 'copilot');
        const task = makeTask({
            payload: {
                kind: 'chat',
                prompt: 'Hello from codex',
                workspaceId: 'ws-abc',
                provider: 'codex',
            } as any,
        });
        await runner.run(task, makeOpts());

        const proc = await store.getProcess(`queue_${task.id}`);
        expect(proc?.metadata?.provider).toBe('codex');
    });

    it('falls back to runner-level provider when payload.provider is absent', async () => {
        // Runner is codex; payload omits provider — should use codex.
        const runner = new ProcessLifecycleRunner(store as any, '/data-dir', vi.fn(), 'codex');
        const task = makeTask({
            payload: {
                kind: 'chat',
                prompt: 'No explicit provider',
                workspaceId: 'ws-abc',
                // provider omitted
            } as any,
        });
        await runner.run(task, makeOpts());

        const proc = await store.getProcess(`queue_${task.id}`);
        expect(proc?.metadata?.provider).toBe('codex');
    });

    it('payload.provider copilot wins over runner-level codex', async () => {
        const runner = new ProcessLifecycleRunner(store as any, '/data-dir', vi.fn(), 'codex');
        const task = makeTask({
            payload: {
                kind: 'chat',
                prompt: 'Use copilot explicitly',
                workspaceId: 'ws-abc',
                provider: 'copilot',
            } as any,
        });
        await runner.run(task, makeOpts());

        const proc = await store.getProcess(`queue_${task.id}`);
        expect(proc?.metadata?.provider).toBe('copilot');
    });

    it('records Auto provider routing metadata from the resolved chat payload', async () => {
        const runner = new ProcessLifecycleRunner(store as any, '/data-dir', vi.fn(), 'copilot');
        const task = makeTask({
            payload: {
                kind: 'chat',
                prompt: 'Use auto',
                workspaceId: 'ws-abc',
                provider: 'codex',
                context: {
                    autoProviderRouting: {
                        selectedByAuto: true,
                        provider: 'codex',
                        fallbackUsed: false,
                        warnings: ['Weekly guard missing.'],
                        decisions: [{ provider: 'codex', selected: true }],
                    },
                },
            } as any,
        });

        await runner.run(task, makeOpts());

        const proc = await store.getProcess(`queue_${task.id}`);
        expect(proc?.metadata?.provider).toBe('codex');
        expect(proc?.metadata?.autoProviderRouting).toMatchObject({
            selectedByAuto: true,
            provider: 'codex',
            fallbackUsed: false,
        });
    });

    it('resolves requested Auto provider routing at execution time and dispatches with the selected provider', async () => {
        const runner = new ProcessLifecycleRunner(store as any, '/data-dir', vi.fn(), 'copilot');
        const task = makeTask({
            payload: {
                kind: 'chat',
                prompt: 'Use auto at execution',
                workspaceId: 'ws-abc',
                context: { autoProviderRouting: { requested: true } },
            } as any,
        });
        const resolveDefaultProvider = vi.fn().mockResolvedValue({
            provider: 'codex',
            selectedByAuto: true,
            fallbackUsed: false,
            warnings: ['Quota cache was stale.'],
            decisions: [{ provider: 'codex', selected: true }],
        });
        const executeByTypeFn = vi.fn().mockResolvedValue({ response: 'done' });

        await runner.run(task, makeOpts({ resolveDefaultProvider, executeByTypeFn }));

        expect(resolveDefaultProvider).toHaveBeenCalledOnce();
        expect((task.payload as any).provider).toBe('codex');
        expect(executeByTypeFn).toHaveBeenCalledWith(expect.objectContaining({
            payload: expect.objectContaining({ provider: 'codex' }),
        }), expect.any(String));
        const proc = await store.getProcess(`queue_${task.id}`);
        expect(proc?.metadata?.provider).toBe('codex');
        expect(proc?.metadata?.autoProviderRouting).toMatchObject({
            requested: true,
            selectedByAuto: true,
            provider: 'codex',
            fallbackUsed: false,
            warnings: ['Quota cache was stale.'],
            decisions: [{ provider: 'codex', selected: true }],
        });
    });

    it('uses and records the Auto fallback provider when no routing rule is eligible', async () => {
        const runner = new ProcessLifecycleRunner(store as any, '/data-dir', vi.fn(), 'codex');
        const task = makeTask({
            payload: {
                kind: 'chat',
                prompt: 'Use auto fallback',
                workspaceId: 'ws-abc',
                context: { autoProviderRouting: { requested: true } },
            } as any,
        });
        const fallback = {
            provider: 'copilot',
            used: true,
            providerEnabled: true,
            providerAvailable: true,
            reason: "No auto provider rule passed; using fallback provider 'copilot'.",
            warnings: [],
        };
        const resolveDefaultProvider = vi.fn().mockResolvedValue({
            provider: 'copilot',
            selectedByAuto: true,
            fallbackUsed: true,
            warnings: [],
            decisions: [{ provider: 'codex', selected: false, reason: 'Quota threshold failed.' }],
            fallback,
        });

        await runner.run(task, makeOpts({ resolveDefaultProvider }));

        const proc = await store.getProcess(`queue_${task.id}`);
        expect(proc?.metadata?.provider).toBe('copilot');
        expect(proc?.metadata?.autoProviderRouting).toMatchObject({
            requested: true,
            provider: 'copilot',
            fallbackUsed: true,
            fallback,
        });
    });

    it('records the SDK effective model on assistant turn and metadata', async () => {
        const runner = new ProcessLifecycleRunner(store as any, '/data-dir', vi.fn(), 'codex');
        const task = makeTask({
            config: { model: 'gpt-5.5' } as any,
            payload: {
                kind: 'chat',
                prompt: 'Use codex',
                workspaceId: 'ws-abc',
                provider: 'codex',
            } as any,
        });

        await runner.run(task, makeOpts({
            executeByTypeFn: vi.fn().mockResolvedValue({
                response: 'done',
                effectiveModel: 'gpt-5.4-mini',
            }),
        }));

        const proc = await store.getProcess(`queue_${task.id}`);
        const assistantTurn = proc?.conversationTurns?.find(turn => turn.role === 'assistant');
        expect(assistantTurn?.model).toBe('gpt-5.4-mini');
        expect(proc?.metadata?.model).toBe('gpt-5.4-mini');
    });
});

// ============================================================================
// Execution-time effort-tier resolution (Auto provider routing)
// ============================================================================

describe('ProcessLifecycleRunner — effort tier resolved against the Auto-selected provider', () => {
    let store: ReturnType<typeof createMockProcessStore>;

    beforeEach(() => {
        vi.clearAllMocks();
        store = createMockProcessStore();
    });

    function makeAutoTask(config: Record<string, unknown>): QueuedTask {
        return makeTask({
            config: config as any,
            payload: {
                kind: 'chat',
                prompt: 'Auto with a tier',
                workspaceId: 'ws-abc',
                context: { autoProviderRouting: { requested: true } },
            } as any,
        });
    }

    function autoResolverFor(provider: string) {
        return vi.fn().mockResolvedValue({
            provider,
            selectedByAuto: true,
            fallbackUsed: false,
            warnings: [],
            decisions: [],
        });
    }

    // Each provider's own `medium` tier, per the hardcoded defaults. Whichever
    // provider Auto lands on must get that provider's tier model — not the
    // default provider's model coerced away to a fallback.
    const MEDIUM_TIER_BY_PROVIDER: Array<[string, string, string | undefined]> = [
        ['copilot', 'gpt-6.1-sol', 'medium'],
        ['codex', 'gpt-6.1-sol', 'medium'],
        ['claude', 'opus', 'medium'],
        ['opencode', 'anthropic/claude-sonnet', 'high'],
    ];

    it.each(MEDIUM_TIER_BY_PROVIDER)(
        'runs the %s medium-tier model %s when Auto selects that provider',
        async (provider, expectedModel, expectedEffort) => {
            const runner = new ProcessLifecycleRunner(store as any, '/data-dir', vi.fn(), 'copilot');
            const task = makeAutoTask({ afterEffortTier: 'medium' });
            const executeByTypeFn = vi.fn().mockResolvedValue({ response: 'done' });

            await runner.run(task, makeOpts({
                resolveDefaultProvider: autoResolverFor(provider),
                executeByTypeFn,
            }));

            expect(task.config.model).toBe(expectedModel);
            expect(task.config.reasoningEffort).toBe(expectedEffort);
            expect(executeByTypeFn).toHaveBeenCalledWith(expect.objectContaining({
                config: expect.objectContaining({ model: expectedModel, reasoningEffort: expectedEffort }),
                payload: expect.objectContaining({ provider }),
            }), expect.any(String));
            const proc = await store.getProcess(`queue_${task.id}`);
            expect(proc?.conversationTurns?.[0].model).toBe(expectedModel);
        },
    );

    it('gives an Auto chat sent without a tier the medium tier, not the CLI default model', async () => {
        const runner = new ProcessLifecycleRunner(store as any, '/data-dir', vi.fn(), 'copilot');
        const task = makeAutoTask({});

        await runner.run(task, makeOpts({ resolveDefaultProvider: autoResolverFor('copilot') }));

        expect(task.config.model).toBe('gpt-6.1-sol');
        expect(task.config.reasoningEffort).toBe('medium');
    });

    it('leaves a non-Auto chat without a model on the provider default', async () => {
        const runner = new ProcessLifecycleRunner(store as any, '/data-dir', vi.fn(), 'copilot');
        const task = makeTask({ payload: { kind: 'chat', prompt: 'hi', workspaceId: 'ws-abc' } as any });

        await runner.run(task, makeOpts({}));

        expect(task.config.model).toBeUndefined();
    });

    it('prefers admin-configured tiers over the hardcoded defaults', async () => {
        const runner = new ProcessLifecycleRunner(store as any, '/data-dir', vi.fn(), 'copilot');
        const task = makeAutoTask({ afterEffortTier: 'high' });

        await runner.run(task, makeOpts({
            resolveDefaultProvider: autoResolverFor('claude'),
            getEffortTiersForProvider: (provider) => provider === 'claude'
                ? { high: { model: 'claude-configured-high', reasoningEffort: 'high' } }
                : undefined,
        }));

        expect(task.config.model).toBe('claude-configured-high');
        expect(task.config.reasoningEffort).toBe('high');
    });

    it('pins no reasoningEffort when the resolved tier pins none', async () => {
        const runner = new ProcessLifecycleRunner(store as any, '/data-dir', vi.fn(), 'copilot');
        const task = makeAutoTask({ afterEffortTier: 'very-low', reasoningEffort: '' });

        // The claude very-low tier (haiku) advertises no effort levels.
        await runner.run(task, makeOpts({ resolveDefaultProvider: autoResolverFor('claude') }));

        expect(task.config.model).toBe('haiku');
        expect(task.config.reasoningEffort).toBeUndefined();
    });

    it('keeps an explicitly requested reasoningEffort over the tier default', async () => {
        const runner = new ProcessLifecycleRunner(store as any, '/data-dir', vi.fn(), 'copilot');
        const task = makeAutoTask({ afterEffortTier: 'medium', reasoningEffort: 'xhigh' });

        await runner.run(task, makeOpts({ resolveDefaultProvider: autoResolverFor('claude') }));

        expect(task.config.model).toBe('opus');
        expect(task.config.reasoningEffort).toBe('xhigh');
    });

    it('leaves an explicitly requested model alone', async () => {
        const runner = new ProcessLifecycleRunner(store as any, '/data-dir', vi.fn(), 'copilot');
        const task = makeAutoTask({ afterEffortTier: 'medium', model: 'opus' });

        await runner.run(task, makeOpts({ resolveDefaultProvider: autoResolverFor('claude') }));

        expect(task.config.model).toBe('opus');
    });

    it.each([
        { model: 'opus' },
        { afterEffortTier: 'medium' },
    ])('rejects incompatible Auto overrides %j before executing', async config => {
        const runner = new ProcessLifecycleRunner(store as any, '/data-dir', vi.fn(), 'copilot');
        const executeByTypeFn = vi.fn();
        const task = makeAutoTask(config);
        await expect(runner.run(task, makeOpts({
            resolveDefaultProvider: autoResolverFor('codex'),
            getEffortTiersForProvider: () => ({ medium: { model: 'opus', reasoningEffort: 'high' } }),
            executeByTypeFn,
        }))).rejects.toThrow(/not compatible with Auto-selected provider 'codex'/);
        expect(executeByTypeFn).not.toHaveBeenCalled();
        expect(await store.getProcess(`queue_${task.id}`)).toBeUndefined();
    });

    it('ignores a non-tier string rather than indexing the tier map with it', async () => {
        const runner = new ProcessLifecycleRunner(store as any, '/data-dir', vi.fn(), 'copilot');
        const task = makeAutoTask({ afterEffortTier: 'constructor' });

        await runner.run(task, makeOpts({ resolveDefaultProvider: autoResolverFor('claude') }));

        expect(task.config.model).toBeUndefined();
    });

    it('does not log a model-coercion warning for a tier-only Auto task', async () => {
        const runner = new ProcessLifecycleRunner(store as any, '/data-dir', vi.fn(), 'copilot');
        const task = makeAutoTask({ afterEffortTier: 'medium' });
        const warn = vi.spyOn(getLogger(), 'warn');

        await runner.run(task, makeOpts({ resolveDefaultProvider: autoResolverFor('claude') }));

        expect(warn).not.toHaveBeenCalledWith(
            expect.anything(),
            expect.stringContaining('Dropping model'),
        );
    });
});

// ============================================================================
// Token usage persistence on queue path
// ============================================================================

describe('ProcessLifecycleRunner — token usage persistence', () => {
    let store: ReturnType<typeof createMockProcessStore>;
    let runner: ProcessLifecycleRunner;

    beforeEach(() => {
        vi.clearAllMocks();
        store = createMockProcessStore();
        runner = new ProcessLifecycleRunner(store as any, '/data-dir', vi.fn());
    });

    const sampleTokenUsage = {
        inputTokens: 100,
        outputTokens: 50,
        cacheReadTokens: 10,
        cacheWriteTokens: 5,
        totalTokens: 165,
        turnCount: 1,
        tokenLimit: 8192,
        currentTokens: 165,
        systemTokens: 1000,
        toolDefinitionsTokens: 2000,
        conversationTokens: 3000,
        cost: 0.002,
        duration: 1200,
    };

    it('persists tokenUsage on the assistant turn when executeByType returns it', async () => {
        const task = makeTask();
        const opts = makeOpts({
            executeByTypeFn: vi.fn().mockResolvedValue({
                response: 'done',
                tokenUsage: sampleTokenUsage,
            }),
        });

        await runner.run(task, opts);

        const proc = await store.getProcess(`queue_${task.id}`);
        const assistantTurn = proc?.conversationTurns?.find(t => t.role === 'assistant');
        expect(assistantTurn?.tokenUsage).toEqual(sampleTokenUsage);
    });

    it('does not add a tokenUsage field when executeByType returns none', async () => {
        const task = makeTask();
        const opts = makeOpts({
            executeByTypeFn: vi.fn().mockResolvedValue({ response: 'done' }),
        });

        await runner.run(task, opts);

        const proc = await store.getProcess(`queue_${task.id}`);
        const assistantTurn = proc?.conversationTurns?.find(t => t.role === 'assistant');
        expect(assistantTurn).not.toHaveProperty('tokenUsage');
    });

    it('persists cumulativeTokenUsage on the process', async () => {
        const task = makeTask();
        const opts = makeOpts({
            executeByTypeFn: vi.fn().mockResolvedValue({
                response: 'done',
                tokenUsage: sampleTokenUsage,
            }),
        });

        await runner.run(task, opts);

        const proc = await store.getProcess(`queue_${task.id}`);
        expect(proc?.cumulativeTokenUsage).toMatchObject({
            inputTokens: 100,
            outputTokens: 50,
            totalTokens: 165,
            turnCount: 1,
        });
    });

    it('accumulates cumulativeTokenUsage across multiple iterations (Ralph-style)', async () => {
        const processId = 'existing-ralph-proc';
        store.processes.set(processId, {
            id: processId,
            type: 'clarification',
            promptPreview: 'test',
            fullPrompt: 'test',
            status: 'completed',
            startTime: new Date(),
            conversationTurns: [],
            cumulativeTokenUsage: {
                inputTokens: 200,
                outputTokens: 100,
                cacheReadTokens: 20,
                cacheWriteTokens: 10,
                totalTokens: 330,
                turnCount: 2,
                cost: 0.004,
                duration: 2400,
            },
        } as any);

        const task = makeTask({
            payload: {
                kind: 'chat',
                prompt: 'Next Ralph iteration',
                processId,
                workspaceId: 'ws-abc',
            } as any,
        });

        const opts = makeOpts({
            executeFollowUpFn: vi.fn().mockResolvedValue({
                response: 'iteration done',
                tokenUsage: sampleTokenUsage,
            }),
        });

        // The follow-up path is handled by executeFollowUpFn not executeByType,
        // so we verify that the runner routes to follow-up when processId is set.
        // We test the queue (new-process) accumulation path here.
        const newTask = makeTask({
            id: 'second-task',
            payload: {
                kind: 'chat',
                prompt: 'second turn',
                workspaceId: 'ws-abc',
            } as any,
        });
        const newProcessId = `queue_${newTask.id}`;
        // Pre-seed with existing cumulative data
        const preExistingCumulative = {
            inputTokens: 200,
            outputTokens: 100,
            cacheReadTokens: 20,
            cacheWriteTokens: 10,
            totalTokens: 330,
            turnCount: 2,
            cost: 0.004,
            duration: 2400,
        };
        // Inject pre-existing cumulative via store pre-population (addProcess is called during run,
        // so we intercept additionalUpdates by checking the resulting value):
        store.addProcess = vi.fn(async (process: any) => {
            store.processes.set(process.id, {
                ...process,
                cumulativeTokenUsage: preExistingCumulative,
            });
        });

        const secondOpts = makeOpts({
            executeByTypeFn: vi.fn().mockResolvedValue({
                response: 'second done',
                tokenUsage: sampleTokenUsage,
            }),
        });

        await runner.run(newTask, secondOpts);

        const proc = await store.getProcess(newProcessId);
        expect(proc?.cumulativeTokenUsage).toMatchObject({
            inputTokens: 200 + 100,  // prev + new
            outputTokens: 100 + 50,
            totalTokens: 330 + 165,
            turnCount: 2 + 1,
            cost: 0.004 + 0.002,
            duration: 2400 + 1200,
            tokenLimit: sampleTokenUsage.tokenLimit,
            currentTokens: sampleTokenUsage.currentTokens,
            systemTokens: sampleTokenUsage.systemTokens,
            toolDefinitionsTokens: sampleTokenUsage.toolDefinitionsTokens,
            conversationTokens: sampleTokenUsage.conversationTokens,
        });
    });

    it('emits a token-usage process event after a successful turn', async () => {
        const task = makeTask({ config: { model: 'gpt-5.5' } as any });
        const opts = makeOpts({
            executeByTypeFn: vi.fn().mockResolvedValue({
                response: 'done',
                tokenUsage: sampleTokenUsage,
            }),
        });

        await runner.run(task, opts);

        const processId = `queue_${task.id}`;
        expect(store.emitProcessEvent).toHaveBeenCalledWith(
            processId,
            expect.objectContaining({
                type: 'token-usage',
                tokenUsage: sampleTokenUsage,
                cumulativeTokenUsage: expect.objectContaining({
                    inputTokens: 100,
                    outputTokens: 50,
                    totalTokens: 165,
                    turnCount: 1,
                    tokenLimit: sampleTokenUsage.tokenLimit,
                    currentTokens: sampleTokenUsage.currentTokens,
                    systemTokens: sampleTokenUsage.systemTokens,
                    toolDefinitionsTokens: sampleTokenUsage.toolDefinitionsTokens,
                    conversationTokens: sampleTokenUsage.conversationTokens,
                }),
                conversationCostEstimate: expect.objectContaining({
                    pricingUnavailable: false,
                    unpricedTurnCount: 0,
                }),
                sessionTokenLimit: sampleTokenUsage.tokenLimit,
                sessionCurrentTokens: sampleTokenUsage.currentTokens,
                sessionSystemTokens: sampleTokenUsage.systemTokens,
                sessionToolTokens: sampleTokenUsage.toolDefinitionsTokens,
                sessionConversationTokens: sampleTokenUsage.conversationTokens,
            }),
        );
    });

    it('does not emit a token-usage event when there is no tokenUsage', async () => {
        const task = makeTask();
        const opts = makeOpts({
            executeByTypeFn: vi.fn().mockResolvedValue({ response: 'done' }),
        });

        await runner.run(task, opts);

        expect(store.emitProcessEvent).not.toHaveBeenCalledWith(
            expect.any(String),
            expect.objectContaining({ type: 'token-usage' }),
        );
    });

    it('persists context window totals and breakdown on the process', async () => {
        const task = makeTask();
        const opts = makeOpts({
            executeByTypeFn: vi.fn().mockResolvedValue({
                response: 'done',
                tokenUsage: sampleTokenUsage,
            }),
        });

        await runner.run(task, opts);

        const proc = await store.getProcess(`queue_${task.id}`);
        expect(proc?.tokenLimit).toBe(sampleTokenUsage.tokenLimit);
        expect(proc?.currentTokens).toBe(sampleTokenUsage.currentTokens);
        expect(proc?.systemTokens).toBe(sampleTokenUsage.systemTokens);
        expect(proc?.toolDefinitionsTokens).toBe(sampleTokenUsage.toolDefinitionsTokens);
        expect(proc?.conversationTokens).toBe(sampleTokenUsage.conversationTokens);
    });
});

// ============================================================================
// metadata.commitChat from context.commitChat
// ============================================================================

describe('ProcessLifecycleRunner — metadata.commitChat from commit-chat context', () => {
    let store: ReturnType<typeof createMockProcessStore>;
    let runner: ProcessLifecycleRunner;

    const FULL_HASH = '5fdf6cd18f978b84fb02b7ac82c740a4d2d7d5e3';

    beforeEach(() => {
        vi.clearAllMocks();
        store = createMockProcessStore();
        runner = new ProcessLifecycleRunner(store as any, '/data-dir', vi.fn());
    });

    it('persists the exact full hash and message for a commit chat', async () => {
        const task = makeTask({
            payload: {
                kind: 'chat',
                prompt: 'What does this commit do?',
                workspaceId: 'ws-abc',
                context: {
                    commitChat: {
                        commitHash: FULL_HASH,
                        commitMessage: '[MoE] Single-launch moe_align for tiny batches with many experts (#32395)',
                    },
                },
            } as any,
        });

        await runner.run(task, makeOpts());

        const proc = await store.getProcess(`queue_${task.id}`);
        expect(proc?.metadata?.commitChat).toEqual({
            commitHash: FULL_HASH,
            commitMessage: '[MoE] Single-launch moe_align for tiny batches with many experts (#32395)',
        });
    });

    it('persists the hash alone when no commit message was supplied', async () => {
        const task = makeTask({
            payload: {
                kind: 'chat',
                prompt: 'Explain',
                workspaceId: 'ws-abc',
                context: { commitChat: { commitHash: FULL_HASH } },
            } as any,
        });

        await runner.run(task, makeOpts());

        expect((await store.getProcess(`queue_${task.id}`))?.metadata?.commitChat)
            .toEqual({ commitHash: FULL_HASH });
    });

    it('omits commitChat for a normal chat', async () => {
        const task = makeTask();
        await runner.run(task, makeOpts());
        expect((await store.getProcess(`queue_${task.id}`))?.metadata?.commitChat).toBeUndefined();
    });

    it('omits commitChat for non-chat tasks that carry a commit hash elsewhere', async () => {
        const task = makeTask({
            type: 'run-script',
            payload: { kind: 'run-script', script: 'echo hi', context: { commitChat: { commitHash: FULL_HASH } } } as any,
        });
        await runner.run(task, makeOpts());
        expect((await store.getProcess(`queue_${task.id}`))?.metadata?.commitChat).toBeUndefined();
    });

    it('omits commitChat when the context object has no usable hash', async () => {
        const task = makeTask({
            payload: {
                kind: 'chat',
                prompt: 'Explain',
                workspaceId: 'ws-abc',
                context: { commitChat: { commitMessage: 'no hash here' } },
            } as any,
        });
        await runner.run(task, makeOpts());
        expect((await store.getProcess(`queue_${task.id}`))?.metadata?.commitChat).toBeUndefined();
    });
});

// ============================================================================
// metadata.pullRequestChat from context.pullRequestChat
// ============================================================================

describe('ProcessLifecycleRunner — metadata.pullRequestChat from PR-chat context', () => {
    let store: ReturnType<typeof createMockProcessStore>;
    let runner: ProcessLifecycleRunner;

    beforeEach(() => {
        vi.clearAllMocks();
        store = createMockProcessStore();
        runner = new ProcessLifecycleRunner(store as any, '/data-dir', vi.fn());
    });

    it('persists every identifying field the PR-chat bindings send', async () => {
        const task = makeTask({
            payload: {
                kind: 'chat',
                prompt: 'Review this PR',
                workspaceId: 'ws-abc',
                context: {
                    pullRequestChat: {
                        prId: '4211',
                        prNumber: 4211,
                        prTitle: 'Suppress the plan save-location directive',
                        repoId: 'ws-abc',
                        originId: 'origin-1',
                    },
                },
            } as any,
        });

        await runner.run(task, makeOpts());

        expect((await store.getProcess(`queue_${task.id}`))?.metadata?.pullRequestChat).toEqual({
            prId: '4211',
            prNumber: 4211,
            prTitle: 'Suppress the plan save-location directive',
            repoId: 'ws-abc',
            originId: 'origin-1',
        });
    });

    it('persists prId alone when the binding omits the optional fields', async () => {
        const task = makeTask({
            payload: {
                kind: 'chat',
                prompt: 'Review this PR',
                workspaceId: 'ws-abc',
                context: { pullRequestChat: { prId: '7' } },
            } as any,
        });

        await runner.run(task, makeOpts());

        expect((await store.getProcess(`queue_${task.id}`))?.metadata?.pullRequestChat)
            .toEqual({ prId: '7' });
    });

    it('omits pullRequestChat for a normal chat', async () => {
        const task = makeTask();
        await runner.run(task, makeOpts());
        expect((await store.getProcess(`queue_${task.id}`))?.metadata?.pullRequestChat).toBeUndefined();
    });

    it('omits pullRequestChat for non-chat tasks that carry PR context elsewhere', async () => {
        const task = makeTask({
            type: 'run-script',
            payload: { kind: 'run-script', script: 'echo hi', context: { pullRequestChat: { prId: '7' } } } as any,
        });
        await runner.run(task, makeOpts());
        expect((await store.getProcess(`queue_${task.id}`))?.metadata?.pullRequestChat).toBeUndefined();
    });

    it('omits pullRequestChat when the context object has no usable prId', async () => {
        const task = makeTask({
            payload: {
                kind: 'chat',
                prompt: 'Review',
                workspaceId: 'ws-abc',
                context: { pullRequestChat: { prTitle: 'no id here' } },
            } as any,
        });
        await runner.run(task, makeOpts());
        expect((await store.getProcess(`queue_${task.id}`))?.metadata?.pullRequestChat).toBeUndefined();
    });
});

// ============================================================================
// Post-response hook (Sentinel auto-compact)
// ============================================================================

describe('ProcessLifecycleRunner — post-response hook', () => {
    let store: ReturnType<typeof createMockProcessStore>;
    let runner: ProcessLifecycleRunner;

    beforeEach(() => {
        store = createMockProcessStore();
        runner = new ProcessLifecycleRunner(store as any, '/data-dir', vi.fn());
    });

    it('fires after a completed new task, before pending messages drain', async () => {
        const calls: string[] = [];
        const task = makeTask();
        await runner.run(task, makeOpts({
            onDrainPendingMessages: vi.fn(async () => { calls.push('drain'); }),
            onResponseCompleted: vi.fn(async (pid: string) => { calls.push(`response:${pid}`); }),
        }));
        expect(calls).toEqual([`response:queue_${task.id}`, 'drain']);
    });

    it.each(['ask', 'autopilot', 'ralph', 'sentinel'])('fires after a completed first %s turn (auto-compact is not mode-gated)', async mode => {
        const task = makeTask({ payload: { kind: 'chat', mode, prompt: 'go', workspaceId: 'ws-abc' } });
        const hook = vi.fn().mockResolvedValue(undefined);
        await runner.run(task, makeOpts({ onResponseCompleted: hook }));
        expect(hook).toHaveBeenCalledExactlyOnceWith(`queue_${task.id}`);
    });

    it('waits for persisted response and absolute usage before firing, never during execution', async () => {
        let finish!: (result: { response: string }) => void;
        const response = new Promise<{ response: string }>(resolve => { finish = resolve; });
        const task = makeTask({ payload: { kind: 'chat', mode: 'sentinel', prompt: 'watch', workspaceId: 'ws-abc' } });
        const processId = `queue_${task.id}`;
        const hook = vi.fn(async (id: string) => {
            const proc = (await store.getProcess(id))!;
            expect(proc.status).toBe('completed');
            expect(proc.currentTokens).toBe(700001);
            expect(proc.tokenLimit).toBeUndefined();
            expect(proc.conversationTurns?.at(-1)).toMatchObject({ role: 'assistant', content: 'persisted reply' });
        });
        const execute = vi.fn(async () => {
            await store.updateProcess(processId, { currentTokens: 700001, tokenLimit: undefined });
            return response;
        });
        const running = runner.run(task, makeOpts({ executeByTypeFn: execute, onResponseCompleted: hook }));
        await vi.waitFor(() => expect(execute).toHaveBeenCalledOnce());
        expect((await store.getProcess(processId))?.status).toBe('running');
        expect(hook).not.toHaveBeenCalled();
        finish({ response: 'persisted reply' });
        expect((await running).success).toBe(true);
        expect(hook).toHaveBeenCalledExactlyOnceWith(processId);
    });

    it('does not fire when the task fails or is cancelled', async () => {
        const hook = vi.fn().mockResolvedValue(undefined);
        await runner.run(makeTask(), makeOpts({ onResponseCompleted: hook, executeByTypeFn: vi.fn().mockRejectedValue(new Error('boom')) }));
        const cancelledTasks = new Set<string>(['task-2']);
        await runner.run(makeTask({ id: 'task-2' }), makeOpts({ cancelledTasks, onResponseCompleted: hook }));
        expect(hook).not.toHaveBeenCalled();
    });

    it.each([['completed', 1], ['failed', 0]] as const)('fires for a follow-up only when it completed (%s)', async (status, expected) => {
        const processId = 'existing-process';
        store.processes.set(processId, { id: processId, type: 'chat', promptPreview: 'p', fullPrompt: 'p', status: 'running',
            startTime: new Date(), conversationTurns: [] } as any);
        const hook = vi.fn().mockResolvedValue(undefined);
        await runner.run(makeTask({ id: 'follow', payload: { kind: 'chat', prompt: 'next', processId, workspaceId: 'ws-abc' } as any }), makeOpts({
            onResponseCompleted: hook,
            executeFollowUpFn: vi.fn(async () => { await store.updateProcess(processId, { status }); }),
        }));
        expect(hook).toHaveBeenCalledTimes(expected);
        if (expected) expect(hook).toHaveBeenCalledWith(processId);
    });
});

describe('ProcessLifecycleRunner: project chat auto-compact default', () => {
    async function start(id: string, payload: Record<string, unknown>, dataDir?: string) {
        const store = createMockProcessStore();
        const runner = new ProcessLifecycleRunner(store, dataDir, () => undefined, 'copilot');
        await runner.run({
            id, repoId: 'group-p', type: 'chat', priority: 'normal', status: 'running', createdAt: Date.now(),
            payload: { kind: 'chat', prompt: 'hi', workspaceId: 'group-p', ...payload }, config: {}, displayName: 'hi',
        } as unknown as QueuedTask, {
            cancelledTasks: new Set(),
            executeFollowUpFn: async () => undefined,
            executeByTypeFn: async () => ({ response: 'done.' }),
            getWorkingDirectoryFn: () => undefined,
        });
        return (await store.getProcess(`queue_${id}`))!.metadata as Record<string, any>;
    }

    it('starts a new project chat with auto-compact on at the configured threshold', async () => {
        expect((await start('orch-default', { mode: 'ask', context: { orchestrator: true } })).autoCompact)
            .toMatchObject({ enabled: true, thresholdTokens: 100_000 });
        const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'orch-compact-'));
        try {
            fs.writeFileSync(path.join(dataDir, 'config.yaml'), 'chat:\n  orchestratorAutoCompactTokens: 70000\n');
            expect((await start('orch-config', { mode: 'ask', context: { orchestrator: true } }, dataDir)).autoCompact)
                .toMatchObject({ enabled: true, thresholdTokens: 70_000 });
        } finally {
            fs.rmSync(dataDir, { recursive: true, force: true });
        }
    });

    it('keeps an explicit setting and leaves other chats without one', async () => {
        expect((await start('orch-own', { mode: 'ask', context: { orchestrator: true, autoCompact: { enabled: false, thresholdTokens: 5 } } })).autoCompact)
            .toEqual({ enabled: false, thresholdTokens: 5 });
        expect((await start('plain', { mode: 'ask' })).autoCompact).toBeUndefined();
    });
});
