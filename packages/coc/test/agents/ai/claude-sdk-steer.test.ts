/**
 * ClaudeSDKService — mid-turn steering.
 *
 * `steerSession()` pushes a user message (priority `'next'`) into the live
 * streaming-input gate of a running turn. A turn held open only by background
 * work takes it at once (the agent is idle); a turn that is settling or has
 * ended refuses so the caller queues the message instead.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

vi.mock('../../../src/agents/claude-cli/runtime', async importOriginal => ({
    ...await importOriginal<typeof import('../../../src/agents/claude-cli/runtime')>(),
    loadClaudeRuntime: vi.fn(),
}));

import { ClaudeSDKService } from '../../../src/agents/claude-sdk-service';
import { loadClaudeRuntime } from '../../../src/agents/claude-cli/runtime';
import { resetSDKLogger } from '../../../src/agents/logger';

const mockDynamicImport = vi.mocked(loadClaudeRuntime);

function deferred(): { promise: Promise<void>; resolve: () => void } {
    let resolve!: () => void;
    const promise = new Promise<void>((r) => { resolve = r; });
    return { promise, resolve };
}

const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

const SESSION = 'sess-steer';
const assistantText = (text: string) => ({ type: 'assistant', session_id: SESSION, message: { content: [{ type: 'text', text }] } });
const resultMsg = () => ({ type: 'result', subtype: 'success', session_id: SESSION });
const taskStarted = (taskId: string) => ({ type: 'system', subtype: 'task_started', task_id: taskId, task_type: 'local_bash' });
const taskNotification = (taskId: string) => ({ type: 'system', subtype: 'task_notification', task_id: taskId, status: 'completed' });

/**
 * Fake `query()`: records every streamed input message, yields `pre`, waits
 * for `release()`, then yields `post`.
 */
function makeFake(pre: object[], post: object[]) {
    const recordedInput: unknown[] = [];
    const reachedPause = deferred();
    const gate = deferred();
    const queryFn = vi.fn((callOptions: { prompt: AsyncIterable<unknown> }) => {
        void (async () => {
            for await (const msg of callOptions.prompt) recordedInput.push(msg);
        })();
        return {
            [Symbol.asyncIterator]() {
                return (async function* () {
                    for (const m of pre) yield m;
                    reachedPause.resolve();
                    await gate.promise;
                    for (const m of post) yield m;
                })();
            },
            return: async (v?: unknown) => ({ done: true as const, value: v }),
        };
    });
    return { queryFn, recordedInput, whenPaused: () => reachedPause.promise, release: gate.resolve };
}

describe('ClaudeSDKService steering', () => {
    let svc: ClaudeSDKService;

    beforeEach(() => {
        svc = new ClaudeSDKService();
        mockDynamicImport.mockReset();
    });

    afterEach(() => {
        resetSDKLogger();
        svc.dispose();
    });

    it('pushes a steer into the running turn with priority "next"', async () => {
        const fake = makeFake([assistantText('working')], [assistantText(' done'), resultMsg()]);
        mockDynamicImport.mockResolvedValue({ query: fake.queryFn });

        const sendP = svc.sendMessage({ prompt: 'start' });
        await fake.whenPaused();
        await flush();

        await expect(svc.steerSession(SESSION, 'also check the tests')).resolves.toBe(true);
        await flush();
        expect(fake.recordedInput).toEqual([
            { type: 'user', message: { role: 'user', content: 'start' }, parent_tool_use_id: null, uuid: expect.any(String) },
            { type: 'user', message: { role: 'user', content: 'also check the tests' }, parent_tool_use_id: null, priority: 'next' },
        ]);

        fake.release();
        const result = await sendP;
        expect(result.success).toBe(true);
        expect(result.response).toBe('working done');
    });

    it('steers an image sent mid-turn as an image block, not just text', async () => {
        const fake = makeFake([assistantText('working')], [assistantText(' done'), resultMsg()]);
        mockDynamicImport.mockResolvedValue({ query: fake.queryFn });
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-steer-img-'));
        const png = path.join(dir, 'shot.png');
        // 1x1 PNG
        fs.writeFileSync(png, Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64'));
        try {
            const sendP = svc.sendMessage({ prompt: 'start' });
            await fake.whenPaused();
            await flush();

            await expect(svc.steerSession(SESSION, 'look at this', [{ type: 'file', path: png }])).resolves.toBe(true);
            await flush();
            expect(fake.recordedInput[1]).toEqual({
                type: 'user',
                message: { role: 'user', content: [
                    { type: 'text', text: 'look at this' },
                    { type: 'image', source: { type: 'base64', media_type: 'image/png', data: expect.any(String) } },
                ] },
                parent_tool_use_id: null,
                priority: 'next',
            });

            fake.release();
            await sendP;
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });

    it('refuses to steer once the turn has ended', async () => {
        const fake = makeFake([assistantText('hi'), resultMsg()], []);
        mockDynamicImport.mockResolvedValue({ query: fake.queryFn });

        const sendP = svc.sendMessage({ prompt: 'start' });
        fake.release();
        await sendP;

        await expect(svc.steerSession(SESSION, 'too late')).resolves.toBe(false);
    });

    it('delivers a steer at once when only background work holds the turn open, then reopens the turn', async () => {
        const fake = makeFake(
            [assistantText('started'), taskStarted('bg1'), resultMsg()],
            [assistantText(' replied'), resultMsg(), taskNotification('bg1'), { type: 'system', subtype: 'session_state_changed', state: 'idle' }],
        );
        mockDynamicImport.mockResolvedValue({ query: fake.queryFn });
        const snapshots: Array<{ agentIdle?: boolean; backgroundTotalActive: number }> = [];

        const sendP = svc.sendMessage({ prompt: 'start', onBackgroundTasksChanged: (info) => snapshots.push(info) });
        await fake.whenPaused();
        await flush();

        // The reply is done and only bg1 runs: the agent is idle.
        expect(snapshots.at(-1)).toMatchObject({ agentIdle: true, backgroundTotalActive: 1 });
        await expect(svc.steerSession(SESSION, 'after result')).resolves.toBe(true);
        await flush();
        expect(fake.recordedInput).toHaveLength(2);
        expect(fake.recordedInput[1]).toMatchObject({ message: { content: 'after result' }, priority: 'next' });
        // Busy again until the steered message is answered.
        expect(snapshots.at(-1)).toMatchObject({ agentIdle: false, backgroundTotalActive: 1 });

        fake.release();
        const result = await sendP;
        expect(result.success).toBe(true);
        expect(result.response).toBe('started replied');
    });

    it('refuses to steer once the turn has started to settle', async () => {
        const fake = makeFake([assistantText('hi'), resultMsg()], []);
        // Hold the settle's context-usage read open so the turn stays registered.
        const usage = deferred();
        const queryFn = vi.fn((callOptions: { prompt: AsyncIterable<unknown> }) => {
            const handle = fake.queryFn(callOptions) as Record<string, unknown>;
            return { ...handle, getContextUsage: async () => { await usage.promise; return undefined; } };
        });
        mockDynamicImport.mockResolvedValue({ query: queryFn });

        const sendP = svc.sendMessage({ prompt: 'start' });
        // The result frame starts the settle, which waits on the usage read.
        await vi.waitFor(() => expect(queryFn).toHaveBeenCalled());
        for (let i = 0; i < 5; i++) await flush();
        await expect(svc.steerSession(SESSION, 'while settling')).resolves.toBe(false);
        usage.resolve();
        fake.release();
        await sendP;
    });

    it('Stop during a background-only wait ends the CLI process tree before the turn returns', async () => {
        const fake = makeFake([assistantText('started'), taskStarted('bg1'), resultMsg()], []);
        const queryFn = vi.fn((callOptions: { prompt: AsyncIterable<unknown>; options?: { onProcessSpawned?: (pid: number) => void } }) => {
            callOptions.options?.onProcessSpawned?.(4242);
            return fake.queryFn(callOptions);
        });
        mockDynamicImport.mockResolvedValue({ query: queryFn });
        const ended = deferred();
        const endTree = vi.spyOn(svc as unknown as { endCliProcessTree(pid: number): Promise<void> }, 'endCliProcessTree')
            .mockImplementation(async () => { await ended.promise; });

        let settled = false;
        const sendP = svc.sendMessage({ prompt: 'start' }).then(r => { settled = true; return r; });
        await fake.whenPaused();
        await flush();
        await svc.abortSession(SESSION);
        fake.release();
        await flush();
        expect(endTree).toHaveBeenCalledWith(4242);
        // The turn reports done only after the tree is gone.
        expect(settled).toBe(false);
        ended.resolve();
        await sendP;
        expect(endTree).toHaveBeenCalledTimes(1);
    });

    it('Stop during a background-only wait reports no running tasks', async () => {
        const fake = makeFake([assistantText('started'), taskStarted('bg1'), resultMsg()], []);
        mockDynamicImport.mockResolvedValue({ query: fake.queryFn });
        vi.spyOn(svc as unknown as { endCliProcessTree(pid: number): Promise<void> }, 'endCliProcessTree').mockResolvedValue(undefined);
        const snapshots: Array<{ agentIdle?: boolean; backgroundTotalActive: number }> = [];

        const sendP = svc.sendMessage({ prompt: 'start', onBackgroundTasksChanged: (info) => snapshots.push(info) });
        await fake.whenPaused();
        await flush();
        expect(snapshots.at(-1)).toMatchObject({ agentIdle: true, backgroundTotalActive: 1 });

        await svc.abortSession(SESSION);
        fake.release();
        await sendP;
        expect(snapshots.at(-1)).toMatchObject({ backgroundTotalActive: 0, agentIdle: false });
    });

    it('counts one background task once when its tool call and its task id both name it', async () => {
        const toolUse = { type: 'assistant', session_id: SESSION, message: { content: [
            { type: 'tool_use', id: 'toolu_01', name: 'Bash', input: { command: 'sleep 90', run_in_background: true } },
        ] } };
        const started = { type: 'system', subtype: 'task_started', task_id: 'bsh_7', tool_use_id: 'toolu_01', task_type: 'local_bash', description: 'Wait 90 seconds' };
        const done = { type: 'system', subtype: 'task_updated', task_id: 'bsh_7', patch: { status: 'completed' } };
        const fake = makeFake([toolUse, started, resultMsg()], [done, { type: 'system', subtype: 'session_state_changed', state: 'idle' }]);
        mockDynamicImport.mockResolvedValue({ query: fake.queryFn });
        const snapshots: Array<{ backgroundTotalActive: number; backgroundShells: Array<{ id: string; description?: string }> }> = [];

        const sendP = svc.sendMessage({ prompt: 'start', onBackgroundTasksChanged: (info) => snapshots.push(info as never) });
        await fake.whenPaused();
        await flush();
        expect(snapshots.at(-1)).toMatchObject({ backgroundTotalActive: 1, backgroundShells: [{ id: 'bsh_7', description: 'Wait 90 seconds' }] });
        expect(Math.max(...snapshots.map(s => s.backgroundTotalActive))).toBe(1);

        fake.release();
        await sendP;
        expect(snapshots.at(-1)).toMatchObject({ backgroundTotalActive: 0 });
    });

    it('a turn that ends normally leaves the CLI tree alone', async () => {
        const fake = makeFake([assistantText('hi'), resultMsg()], []);
        const queryFn = vi.fn((callOptions: { prompt: AsyncIterable<unknown>; options?: { onProcessSpawned?: (pid: number) => void } }) => {
            callOptions.options?.onProcessSpawned?.(4243);
            return fake.queryFn(callOptions);
        });
        mockDynamicImport.mockResolvedValue({ query: queryFn });
        const endTree = vi.spyOn(svc as unknown as { endCliProcessTree(pid: number): Promise<void> }, 'endCliProcessTree');
        const sendP = svc.sendMessage({ prompt: 'start' });
        fake.release();
        await sendP;
        expect(endTree).not.toHaveBeenCalled();
    });

    it('Stop tasks on a finished reply ends the tree and completes the turn as a success, not a Stop', async () => {
        const fake = makeFake([assistantText('server is up'), taskStarted('bg1'), resultMsg()], []);
        const queryFn = vi.fn((callOptions: { prompt: AsyncIterable<unknown>; options?: { onProcessSpawned?: (pid: number) => void } }) => {
            callOptions.options?.onProcessSpawned?.(4250);
            return fake.queryFn(callOptions);
        });
        mockDynamicImport.mockResolvedValue({ query: queryFn });
        const endTree = vi.spyOn(svc as unknown as { endCliProcessTree(pid: number): Promise<void> }, 'endCliProcessTree')
            .mockResolvedValue(undefined);
        const snapshots: Array<{ agentIdle?: boolean; backgroundTotalActive: number }> = [];

        const sendP = svc.sendMessage({ prompt: 'start', onBackgroundTasksChanged: (info) => snapshots.push(info) });
        await fake.whenPaused();
        await flush();

        await expect(svc.stopBackgroundTasks(SESSION)).resolves.toBe(true);
        expect(endTree).toHaveBeenCalledWith(4250);
        expect(snapshots.at(-1)).toMatchObject({ backgroundTotalActive: 0, agentIdle: false });
        // The turn is settling: nothing more joins it.
        await expect(svc.steerSession(SESSION, 'late')).resolves.toBe(false);

        fake.release();
        const result = await sendP;
        expect(result.success).toBe(true);
        expect(result.response).toBe('server is up');
    });

    it('Stop tasks reports success even when ending the tree kills the CLI mid-stream', async () => {
        const reachedPause = deferred();
        const gate = deferred();
        const queryFn = vi.fn((callOptions: { prompt: AsyncIterable<unknown> }) => {
            void (async () => { for await (const _ of callOptions.prompt) { /* drain */ } })();
            return {
                [Symbol.asyncIterator]() {
                    return (async function* () {
                        yield assistantText('done');
                        yield taskStarted('bg1');
                        yield resultMsg();
                        reachedPause.resolve();
                        await gate.promise;
                        throw new Error('Claude Code process terminated by signal SIGTERM');
                    })();
                },
                return: async (v?: unknown) => ({ done: true as const, value: v }),
            };
        });
        mockDynamicImport.mockResolvedValue({ query: queryFn });
        vi.spyOn(svc as unknown as { endCliProcessTree(pid: number): Promise<void> }, 'endCliProcessTree').mockResolvedValue(undefined);

        const sendP = svc.sendMessage({ prompt: 'start' });
        await reachedPause.promise;
        await flush();
        await expect(svc.stopBackgroundTasks(SESSION)).resolves.toBe(true);
        gate.resolve();
        const result = await sendP;
        expect(result.success).toBe(true);
        expect(result.response).toBe('done');
    });

    it('Stop tasks is refused while the agent is still working, so the caller stops the turn normally', async () => {
        const fake = makeFake([assistantText('working'), taskStarted('bg1')], [resultMsg(), taskNotification('bg1'), { type: 'system', subtype: 'session_state_changed', state: 'idle' }]);
        mockDynamicImport.mockResolvedValue({ query: fake.queryFn });
        const sendP = svc.sendMessage({ prompt: 'start' });
        await fake.whenPaused();
        await flush();
        await expect(svc.stopBackgroundTasks(SESSION)).resolves.toBe(false);
        await expect(svc.stopBackgroundTasks('no-such-session')).resolves.toBe(false);
        fake.release();
        await sendP;
    });

    it('returns false for an unknown session', async () => {
        await expect(svc.steerSession('no-such-session', 'hello')).resolves.toBe(false);
    });
});
