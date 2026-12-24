/**
 * Commands a chat's agent left running after its turn ended (a detached
 * install, a dev server): tracked until their process exits, so the chat, the
 * server and the queue's running count say work is still running.
 *
 * Regression: a chat showed "needs you" while its background uninstall ran;
 * an idle check saw nothing running and a restart killed the uninstall.
 */

import { describe, it, expect, vi } from 'vitest';
import { spawn } from 'child_process';
import { once } from 'events';
import { captureProcessTree, terminateProcessTree } from '@plusplusoneplusplus/coc-native';
import { SqliteProcessStore, type AIProcess } from '@plusplusoneplusplus/forge';
import { formatResidualTasksStatus } from '@plusplusoneplusplus/coc-shared/coc';
import { backgroundCommandsTracker, BackgroundCommandsTracker, BackgroundTasksRegistry, isPidAlive } from '../../../src/server/streaming/background-tasks-registry';
import { cancelConversation } from '../../../src/server/processes/cancel-conversation';
import { clearStaleBackgroundCommandStatus, syncBackgroundCommandStatus, watchBackgroundCommandStatus } from '../../../src/server/processes/background-command-status';
import { countRunningWork, readRunningProcessIds } from '../../../src/server/processes/running-work';
import { BaseExecutor } from '../../../src/server/executors/base-executor';

function trackerWith(alive: Set<number>) {
    return new BackgroundCommandsTracker({
        isAlive: pid => alive.has(pid),
        captureTree: async rootPid => ({ rootPid, members: [{ pid: rootPid, ppid: 0, name: 'test' }] }),
        readIdentity: async () => 'test-process',
    });
}

function chat(id: string, status: AIProcess['status'], extra: Record<string, unknown> = {}, workspaceId = 'ws-1'): AIProcess {
    return {
        id, type: 'clarification', promptPreview: 'p', fullPrompt: 'p', status, startTime: new Date(),
        metadata: { type: 'chat', workspaceId, ...extra },
    } as AIProcess;
}

const liveText = async (store: SqliteProcessStore, id: string) =>
    ((await store.getProcess(id))?.metadata as { liveStatus?: { text?: string } } | undefined)?.liveStatus?.text;

describe('isPidAlive', () => {
    it('is true for this process and false for a pid that cannot exist', () => {
        expect(isPidAlive(process.pid)).toBe(true);
        expect(isPidAlive(2 ** 22 + 12345)).toBe(false);
    });
});

describe('BackgroundCommandsTracker', () => {
    it('does not signal a live command whose tree could not be identified', async () => {
        const terminateTree = vi.fn();
        const tracker = new BackgroundCommandsTracker({
            isAlive: () => true,
            captureTree: async rootPid => ({ rootPid, members: [] }),
            terminateTree,
        });
        tracker.set('a', [{ id: 's1', pid: 4242 }]);
        await expect(tracker.stop('a')).rejects.toThrow('cannot be stopped here');
        expect(terminateTree).not.toHaveBeenCalled();
        expect(tracker.get('a')).toHaveLength(1);
        expect(tracker.get('a')[0].description).toContain('cannot be stopped here');
    });

    it('still stops a command whose child exited while it was identified', async () => {
        const readIdentity = vi.fn(async (pid: number) => pid === 4242 ? 'command' : undefined);
        const terminateTree = vi.fn(async () => ({ signalled: [4242], survivors: [] }));
        const alive = new Set([4242]);
        const root = { pid: 4242, ppid: 1, name: 'node' };
        const tracker = new BackgroundCommandsTracker({
            isAlive: pid => alive.has(pid),
            captureTree: async rootPid => ({ rootPid, members: [root, { pid: 4243, ppid: 4242, name: 'ps' }] }),
            readIdentity,
            terminateTree: async tree => { alive.clear(); return terminateTree(tree); },
        });
        tracker.set('a', [{ id: 's1', pid: 4242, description: 'dev server' }]);
        await vi.waitFor(() => expect(readIdentity).toHaveBeenCalledTimes(2));
        await new Promise(resolve => setImmediate(resolve));
        expect(tracker.get('a')[0].description).toBe('dev server');
        await tracker.stop('a');
        expect(terminateTree).toHaveBeenCalledWith({ rootPid: 4242, members: [root] });
    });

    it('surfaces termination failures and keeps commands that are still alive', async () => {
        const tracker = new BackgroundCommandsTracker({
            isAlive: () => true,
            captureTree: async rootPid => ({ rootPid, members: [{ pid: rootPid, ppid: 1, name: 'node' }] }),
            terminateTree: async () => ({ signalled: [], survivors: [4242] }),
            readIdentity: async () => 'original-process',
        });
        tracker.set('a', [{ id: 's1', pid: 4242 }]);
        await expect(tracker.stop('a')).rejects.toThrow('still running');
        expect(tracker.get('a')).toHaveLength(1);
    });

    it('waits for a killed process that is still exiting after the process list dropped it', async () => {
        // Windows: `taskkill /F` returns, and the process list no longer shows
        // the command, a moment before the process itself is gone.
        let checks = 0;
        const tracker = new BackgroundCommandsTracker({
            isAlive: () => checks++ < 4,
            captureTree: async rootPid => ({ rootPid, members: [{ pid: rootPid, ppid: 1, name: 'node' }] }),
            terminateTree: async () => ({ signalled: [4242], survivors: [] }),
            readIdentity: async () => 'original-process',
        });
        tracker.set('a', [{ id: 's1', pid: 4242 }]);
        await expect(tracker.stop('a')).resolves.toBe(true);
        expect(tracker.get('a')).toEqual([]);
    });

    it('still reports a killed process that does not exit in time', async () => {
        const tracker = new BackgroundCommandsTracker({
            isAlive: () => true,
            captureTree: async rootPid => ({ rootPid, members: [{ pid: rootPid, ppid: 1, name: 'node' }] }),
            terminateTree: async () => ({ signalled: [4242], survivors: [] }),
            readIdentity: async () => 'original-process',
        });
        tracker.set('a', [{ id: 's1', pid: 4242 }]);
        const started = Date.now();
        await expect(tracker.stop('a')).rejects.toThrow('still running after Stop');
        expect(Date.now() - started).toBeGreaterThanOrEqual(1900);
        expect(tracker.get('a')).toHaveLength(1);
    });

    it('never signals a PID reused by another identical executable', async () => {
        const readIdentity = vi.fn().mockResolvedValue('original-process');
        const terminateTree = vi.fn(async () => ({ signalled: [], survivors: [] }));
        const tracker = new BackgroundCommandsTracker({
            isAlive: () => true,
            captureTree: async rootPid => ({ rootPid, members: [{ pid: rootPid, ppid: 1, name: 'node' }] }),
            readIdentity,
            terminateTree,
        });
        tracker.set('a', [{ id: 's1', pid: 4242, description: 'same command' }]);
        await vi.waitFor(() => expect(readIdentity).toHaveBeenCalledOnce());
        readIdentity.mockResolvedValue('other-process');
        await tracker.stop('a');
        expect(terminateTree).toHaveBeenCalledWith({ rootPid: 4242, members: [] });
        expect(tracker.get('a')).toEqual([]);
    });

    it('removes a detached command when it exits', async () => {
        const command = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 250)'], { detached: true, stdio: 'ignore' });
        const exited = once(command, 'exit');
        const tracker = new BackgroundCommandsTracker();
        try {
            await once(command, 'spawn');
            tracker.set('a', [{ id: 's1', pid: command.pid!, description: 'detached command' }]);
            expect(tracker.get('a')).toHaveLength(1);
            await exited;
            tracker.sweep();
            expect(tracker.get('a')).toEqual([]);
        } finally {
            if (command.exitCode === null && command.signalCode === null) command.kill('SIGKILL');
            await exited;
            tracker.dispose();
        }
    });

    it('keeps live commands per chat, counts them, and drops them as their process exits', () => {
        const alive = new Set([10, 11, 20]);
        const tracker = trackerWith(alive);
        const changes: Array<[string, number]> = [];
        tracker.onChange((id, commands) => changes.push([id, commands.length]));

        tracker.set('a', [{ id: 's1', pid: 10, description: 'install' }, { id: 's2', pid: 11 }, { id: 'gone', pid: 99 }]);
        tracker.set('b', [{ id: 's3', pid: 20 }]);
        expect(tracker.get('a').map(c => c.id)).toEqual(['s1', 's2']);
        expect(tracker.total()).toBe(3);
        expect(tracker.processIds().sort()).toEqual(['a', 'b']);

        alive.delete(11);
        tracker.sweep();
        expect(tracker.get('a').map(c => c.id)).toEqual(['s1']);
        alive.delete(10);
        alive.delete(20);
        tracker.sweep();
        expect(tracker.total()).toBe(0);
        expect(tracker.processIds()).toEqual([]);
        expect(changes).toEqual([['a', 2], ['b', 1], ['a', 1], ['a', 0], ['b', 0]]);
    });

    describe('Stop after a detached command outlives its turn', () => {
        it('ends only this chat\'s identical command and leaves both finished replies intact', async () => {
            // Both run until the test ends them: Stop lists processes several times, and
            // on a busy Windows runner that took over 30 s, long enough for a command
            // that ended on its own timer to be gone before the test looked at it.
            const args = ['-e', 'setInterval(() => {}, 60000)'];
            const first = spawn(process.execPath, args, { detached: true, stdio: 'ignore' });
            const second = spawn(process.execPath, args, { detached: true, stdio: 'ignore' });
            const firstExit = once(first, 'exit');
            const secondExit = once(second, 'exit');
            const store = new SqliteProcessStore({ dbPath: ':memory:' });
            const trees = [];
            try {
                await Promise.all([once(first, 'spawn'), once(second, 'spawn')]);
                trees.push(...await Promise.all([captureProcessTree(first.pid!), captureProcessTree(second.pid!)]));
                await store.addProcess(chat('detached-a', 'completed'));
                await store.addProcess(chat('detached-b', 'completed'));
                backgroundCommandsTracker.set('detached-a', [{ id: '0', description: 'same command', pid: first.pid! }]);
                backgroundCommandsTracker.set('detached-b', [{ id: '0', description: 'same command', pid: second.pid! }]);
                await expect(cancelConversation(store, undefined, 'detached-a', 'wrong-workspace')).rejects.toThrow('not found');
                expect(isPidAlive(first.pid!)).toBe(true);
                const result = await cancelConversation(store, undefined, 'detached-a', 'ws-1');
                expect(result).toMatchObject({ cancelled: true, backgroundTasksStopped: true, status: 'completed' });
                await firstExit;
                expect(isPidAlive(first.pid!)).toBe(false);
                expect(isPidAlive(second.pid!)).toBe(true);
                expect(backgroundCommandsTracker.get('detached-a')).toEqual([]);
                // It can still be stopped, so it isn't marked.
                expect(backgroundCommandsTracker.get('detached-b').map(c => c.description)).toEqual(['same command']);
                expect((await store.getProcess('detached-a'))?.status).toBe('completed');
                expect((await store.getProcess('detached-b'))?.status).toBe('completed');
            } finally {
                for (const tree of trees) await terminateProcessTree(tree);
                if (first.exitCode === null && first.signalCode === null) first.kill('SIGKILL');
                if (second.exitCode === null && second.signalCode === null) second.kill('SIGKILL');
                await Promise.all([firstExit, secondExit]);
                backgroundCommandsTracker.dispose();
            }
        });
    });

    it('a sweep with nothing exited notifies nobody; a set with nothing alive and nothing before is silent', () => {
        const tracker = trackerWith(new Set([1]));
        const listener = vi.fn();
        tracker.onChange(listener);
        tracker.set('x', [{ id: 's', pid: 2 }]);
        expect(listener).not.toHaveBeenCalled();
        tracker.set('y', [{ id: 's', pid: 1 }]);
        tracker.sweep();
        expect(listener).toHaveBeenCalledTimes(1);
    });
});

describe('BaseExecutor background handler, after the turn', () => {
    class TestExecutor extends BaseExecutor {
        readonly idle: string[] = [];
        handler(processId: string) { return this.buildBackgroundTaskHandler(processId); }
        protected override onBackgroundAgentIdle(processId: string): void { this.idle.push(processId); }
    }

    it('records shells with a pid in the tracker and treats the report as no live turn state', () => {
        const store = { emitProcessEvent: vi.fn() } as never;
        const registry = new BackgroundTasksRegistry();
        const tracker = trackerWith(new Set([4242]));
        const executor = new TestExecutor(store, undefined, registry, tracker);
        executor.handler('p1')({
            backgroundAgents: [],
            backgroundShells: [{ id: 'sh1', description: 'Uninstall .NET', pid: 4242 }, { id: 'sh2', description: 'no pid' }],
            backgroundTotalActive: 2,
            backgroundWaitingForDrain: false,
            afterTurn: true,
        });
        expect(tracker.get('p1')).toEqual([{ id: 'sh1', description: 'Uninstall .NET', pid: 4242 }]);
        expect(registry.get('p1')).toBeUndefined();
        expect((store as { emitProcessEvent: ReturnType<typeof vi.fn> }).emitProcessEvent).not.toHaveBeenCalled();
        expect(executor.idle).toEqual([]);
    });
});

describe('background command status line', () => {
    const residual = formatResidualTasksStatus([{ description: 'Uninstall .NET' }]);

    it('rewrites and then removes an idle chat\'s line as its commands exit', async () => {
        const store = new SqliteProcessStore({ dbPath: ':memory:' });
        await store.addProcess(chat('p1', 'completed', { liveStatus: { text: formatResidualTasksStatus([{ description: 'a' }, { description: 'b' }]), at: '2026-12-20T00:00:00Z' } }));
        await syncBackgroundCommandStatus(store, 'p1', [{ id: 's', description: 'b', pid: 1 }]);
        expect(await liveText(store, 'p1')).toBe(formatResidualTasksStatus([{ description: 'b' }]));
        await syncBackgroundCommandStatus(store, 'p1', []);
        expect(await liveText(store, 'p1')).toBeUndefined();
    });

    it('never touches a running chat or a line that is not a residual one', async () => {
        const store = new SqliteProcessStore({ dbPath: ':memory:' });
        await store.addProcess(chat('run', 'running', { liveStatus: { text: residual, at: '2026-12-20T00:00:00Z' } }));
        await store.addProcess(chat('intent', 'completed', { liveStatus: { text: 'Running tests', at: '2026-12-20T00:00:00Z' } }));
        await syncBackgroundCommandStatus(store, 'run', []);
        await syncBackgroundCommandStatus(store, 'intent', []);
        expect(await liveText(store, 'run')).toBe(residual);
        expect(await liveText(store, 'intent')).toBe('Running tests');
    });

    it('follows the tracker once watched', async () => {
        const store = new SqliteProcessStore({ dbPath: ':memory:' });
        await store.addProcess(chat('p2', 'completed', { liveStatus: { text: residual, at: '2026-12-20T00:00:00Z' } }));
        const alive = new Set([7]);
        const tracker = trackerWith(alive);
        const stop = watchBackgroundCommandStatus(store, tracker);
        tracker.set('p2', [{ id: 's', description: 'Uninstall .NET', pid: 7 }]);
        alive.clear();
        tracker.sweep();
        await vi.waitFor(async () => expect(await liveText(store, 'p2')).toBeUndefined());
        stop();
    });

    it('at startup clears residual lines left on finished chats, and only those', async () => {
        const store = new SqliteProcessStore({ dbPath: ':memory:' });
        await store.addProcess(chat('stale', 'completed', { liveStatus: { text: residual, at: '2026-12-20T00:00:00Z' } }));
        await store.addProcess(chat('run', 'running', { liveStatus: { text: residual, at: '2026-12-20T00:00:00Z' } }));
        await store.addProcess(chat('plain', 'completed'));
        expect(await clearStaleBackgroundCommandStatus(store)).toBe(1);
        expect(await liveText(store, 'stale')).toBeUndefined();
        expect(await liveText(store, 'run')).toBe(residual);
    });
});

describe('running work counts chats with commands left running', () => {
    it('adds tracked chats to the running ids, each once, scoped to a workspace when asked', async () => {
        const store = new SqliteProcessStore({ dbPath: ':memory:' });
        await store.addProcess(chat('busy', 'running'));
        await store.addProcess(chat('idle-cmd', 'completed'));
        await store.addProcess(chat('other-ws', 'completed', {}, 'ws-2'));
        const tracker = trackerWith(new Set([1]));
        tracker.set('idle-cmd', [{ id: 's', pid: 1 }]);
        tracker.set('busy', [{ id: 's', pid: 1 }]);
        tracker.set('other-ws', [{ id: 's', pid: 1 }]);

        const all = await readRunningProcessIds(store, undefined, tracker);
        expect(all.sort()).toEqual(['busy', 'idle-cmd', 'other-ws']);
        expect(countRunningWork([], all)).toBe(3);
        expect((await readRunningProcessIds(store, 'ws-1', tracker)).sort()).toEqual(['busy', 'idle-cmd']);
    });
});
