/**
 * Verifies shell-script spawning, output capture, timeout handling,
 * exit-code propagation, and output-file persistence in ShellExecutor.
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { EventEmitter } from 'events';
import { getLogger, LogCategory } from '@plusplusoneplusplus/coc-core';
import { InternalChannelError } from '@plusplusoneplusplus/coc-native';
import type { QueuedTask } from '@plusplusoneplusplus/forge';
import { ShellExecutor } from '../../../src/server/executors/shell-executor';
import { createMockProcessStore } from '../helpers/mock-process-store';

// ============================================================================
// Mock child_process
// ============================================================================

interface FakeChild extends EventEmitter {
    stdout: EventEmitter;
    stderr: EventEmitter;
    kill: ReturnType<typeof vi.fn>;
}

function makeFakeChild(): FakeChild {
    const child = new EventEmitter() as FakeChild;
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.kill = vi.fn(() => {
        setImmediate(() => child.emit('close', null));
    });
    return child;
}

const mockSpawn = vi.fn();
vi.mock('child_process', () => ({
    spawn: (...args: any[]) => mockSpawn(...args),
}));

const server = vi.hoisted(() => ({ queue: 'node', call: vi.fn() }));
vi.mock('@plusplusoneplusplus/coc-native', async importOriginal => ({
    ...await importOriginal<object>(), storeOwner: () => server.queue, internalChannel: () => ({ call: server.call }),
}));

// ============================================================================
// Helpers
// ============================================================================

function makeTask(overrides?: Partial<QueuedTask>): QueuedTask {
    return {
        id: 'sh-1',
        type: 'run-script',
        priority: 'normal',
        status: 'running',
        createdAt: Date.now(),
        payload: { kind: 'run-script', script: 'echo hello' },
        config: {},
        ...overrides,
    };
}

// ============================================================================
// ShellExecutor.execute — happy path
// ============================================================================

describe('ShellExecutor', () => {
    let store: ReturnType<typeof createMockProcessStore>;

    beforeEach(() => {
        store = createMockProcessStore();
        mockSpawn.mockReset();
        server.queue = 'node';
        server.call.mockReset();
    });

    it('happy path — exit 0, captures stdout', async () => {
        const child = makeFakeChild();
        mockSpawn.mockReturnValue(child);

        const executor = new ShellExecutor(store);
        const task = makeTask();

        const resultPromise = executor.execute(task);

        setImmediate(() => {
            child.stdout.emit('data', Buffer.from('hello\n'));
            child.emit('close', 0);
        });

        const result = await resultPromise;

        expect(result.success).toBe(true);
        expect(result.result.stdout).toBe('hello\n');
        expect(result.result.stderr).toBe('');
        expect(result.result.exitCode).toBe(0);
        expect(result.timedOut).toBe(false);
        expect(result.response).toContain('✅ Success');
        expect(result.response).toContain('hello');
    });

    it('non-zero exit — success false, captures stderr', async () => {
        const child = makeFakeChild();
        mockSpawn.mockReturnValue(child);

        const executor = new ShellExecutor(store);
        const task = makeTask({ id: 'sh-2' });

        const resultPromise = executor.execute(task);

        setImmediate(() => {
            child.stderr.emit('data', Buffer.from('error output'));
            child.emit('close', 1);
        });

        const result = await resultPromise;

        expect(result.success).toBe(false);
        expect(result.result.exitCode).toBe(1);
        expect(result.result.stderr).toBe('error output');
        expect(result.response).toContain('❌ Failed');
        expect(result.response).toContain('error output');
    });

    it('timeout — kills process, timedOut true, exitCode null', async () => {
        const child = makeFakeChild();
        mockSpawn.mockReturnValue(child);

        const executor = new ShellExecutor(store);
        const task = makeTask({ id: 'sh-3', config: { timeoutMs: 50 } });

        const result = await executor.execute(task);

        expect(child.kill).toHaveBeenCalled();
        expect(result.timedOut).toBe(true);
        expect(result.success).toBe(false);
        expect(result.result.exitCode).toBeNull();
        expect(result.response).toContain('Timed out');
    }, 2000);

    it('a stopped script never succeeds, whatever its shell says', async () => {
        const child = Object.assign(makeFakeChild(), { pid: 0x7fffffff });
        mockSpawn.mockReturnValue(child);
        const stop = new AbortController();
        const resultPromise = new ShellExecutor(store).execute(makeTask({ id: 'sh-4' }), stop.signal);
        stop.abort();
        child.emit('close', 0);
        expect(await resultPromise).toMatchObject({ success: false, result: { exitCode: null } });
    });

    it('uses payload workingDirectory over default', async () => {
        const child = makeFakeChild();
        mockSpawn.mockReturnValue(child);

        const executor = new ShellExecutor(store, undefined, '/default/dir');
        const task = makeTask({
            payload: { kind: 'run-script', script: 'ls', workingDirectory: '/custom/dir' },
        });

        const resultPromise = executor.execute(task);
        setImmediate(() => child.emit('close', 0));
        await resultPromise;

        expect(mockSpawn).toHaveBeenCalledWith('ls', [], expect.objectContaining({
            shell: true,
            cwd: '/custom/dir',
        }));
    });

    it('falls back to defaultWorkingDirectory when payload has none', async () => {
        const child = makeFakeChild();
        mockSpawn.mockReturnValue(child);

        const executor = new ShellExecutor(store, undefined, '/default/dir');
        const task = makeTask({ payload: { kind: 'run-script', script: 'pwd' } });

        const resultPromise = executor.execute(task);
        setImmediate(() => child.emit('close', 0));
        await resultPromise;

        expect(mockSpawn).toHaveBeenCalledWith('pwd', [], expect.objectContaining({
            cwd: '/default/dir',
        }));
    });

    it('spawn error — rejects with error', async () => {
        const child = makeFakeChild();
        mockSpawn.mockReturnValue(child);

        const executor = new ShellExecutor(store);
        const task = makeTask({ id: 'sh-err' });

        const resultPromise = executor.execute(task);
        setImmediate(() => child.emit('error', new Error('spawn ENOENT')));

        await expect(resultPromise).rejects.toThrow('spawn ENOENT');
    });

    it('passes shell: true to spawn', async () => {
        const child = makeFakeChild();
        mockSpawn.mockReturnValue(child);

        const executor = new ShellExecutor(store);
        const task = makeTask({ payload: { kind: 'run-script', script: 'git status' } });

        const resultPromise = executor.execute(task);
        setImmediate(() => child.emit('close', 0));
        await resultPromise;

        expect(mockSpawn).toHaveBeenCalledWith('git status', [], expect.objectContaining({
            shell: true,
        }));
    });

    // ========================================================================
    // Output persistence
    // ========================================================================

    it('does not call persistOutput when dataDir is not set', async () => {
        const child = makeFakeChild();
        mockSpawn.mockReturnValue(child);

        const executor = new ShellExecutor(store); // no dataDir
        const task = makeTask({ payload: { kind: 'run-script', script: 'echo x' } });

        const resultPromise = executor.execute(task);
        setImmediate(() => {
            child.stdout.emit('data', Buffer.from('x\n'));
            child.emit('close', 0);
        });
        await resultPromise;

        // updateProcess is only called by persistOutput (which should not run without dataDir)
        expect(store.updateProcess).not.toHaveBeenCalled();
    });

    // ========================================================================
    // With the task queue in coc-server
    // ========================================================================

    describe('when coc-server has the queue', () => {
        const ran = { stdout: 'hi\n', stderr: '', exitCode: 0, timedOut: false, durationMs: 7 };
        const task = makeTask({ payload: { kind: 'run-script', script: 'echo hi', workingDirectory: '/repo' }, config: { timeoutMs: 900 } });

        beforeEach(() => { server.queue = 'server'; });

        it('runs the script there and reports it the same way', async () => {
            server.call.mockResolvedValue(ran);
            const result = await new ShellExecutor(store).execute(task);
            expect(server.call.mock.calls).toEqual([
                ['shell_scripts', 'run', { id: expect.any(String), script: 'echo hi', workingDirectory: '/repo', timeoutMs: 900 }, 0],
            ]);
            expect(result).toMatchObject({ success: true, durationMs: 7, timedOut: false, result: { stdout: 'hi\n', stderr: '', exitCode: 0 } });
            expect(result.response).toContain('hi');
            expect(mockSpawn).not.toHaveBeenCalled();
        });

        it('keeps the queue default timeout unless explicitly disabled', async () => {
            server.call.mockResolvedValue(ran);
            await new ShellExecutor(store).execute(makeTask());
            expect(server.call.mock.calls[0][2].timeoutMs).toBe(8 * 60 * 60 * 1000);
            await new ShellExecutor(store).execute(makeTask({ config: { timeoutMs: 0 } }));
            expect(server.call.mock.calls[1][2].timeoutMs).toBeUndefined();
        });

        it.each([
            ['failed', { ...ran, exitCode: 3 }],
            ['took too long', { ...ran, exitCode: null, timedOut: true }],
        ])('reports a script that %s', async (_name, answer) => {
            server.call.mockResolvedValue(answer);
            expect(await new ShellExecutor(store).execute(task)).toMatchObject({ success: false, timedOut: answer.timedOut });
        });

        it('fails with its error, and does not run the script here', async () => {
            server.call.mockRejectedValue(new Error('no such folder'));
            await expect(new ShellExecutor(store).execute(task)).rejects.toThrow('no such folder');
            expect(mockSpawn).not.toHaveBeenCalled();
        });

        it.each([
            'spawn /bin/sh ENOENT',
            'spawn C:\\Windows\\system32\\cmd.exe ENOENT',
        ])('keeps the channel error in the log but returns %s', async reason => {
            const full = `coc-server: ${reason}`;
            const warn = vi.spyOn(getLogger(), 'warn');
            try {
                const error = new InternalChannelError('internal', full, 500);
                server.call.mockRejectedValue(error);
                await expect(new ShellExecutor(store).execute(task)).rejects.toMatchObject({ message: reason, cause: error });
                expect(warn).toHaveBeenCalledWith(LogCategory.AI, expect.stringContaining(full));
            } finally {
                warn.mockRestore();
            }
        });

        it('preserves transport errors unchanged', async () => {
            const error = new InternalChannelError('unavailable', 'coc-server internal channel unreachable (ECONNREFUSED)');
            server.call.mockRejectedValue(error);
            await expect(new ShellExecutor(store).execute(task)).rejects.toBe(error);
        });

        it('ends the script when the task is stopped', async () => {
            let finish: (answer: object) => void = () => undefined;
            server.call.mockImplementation((_area: string, op: string) => op === 'run' ? new Promise(resolve => { finish = resolve; }) : Promise.resolve(null));
            const stop = new AbortController();
            const result = new ShellExecutor(store).execute(task, stop.signal);
            stop.abort();
            const [run, stopped] = server.call.mock.calls;
            expect(stopped).toEqual(['shell_scripts', 'stop', { id: run[2].id }]);
            finish({ ...ran, exitCode: null });
            expect(await result).toMatchObject({ success: false });
        });

        it('starts nothing for a task that was already stopped', async () => {
            await expect(new ShellExecutor(store).execute(task, AbortSignal.abort())).rejects.toThrow('Task cancelled');
            expect(server.call).not.toHaveBeenCalled();
        });
    });
});
