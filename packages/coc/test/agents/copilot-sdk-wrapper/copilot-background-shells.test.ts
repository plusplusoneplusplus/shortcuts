import { describe, it, expect, vi } from 'vitest';
import { abortWithShells, listRunningCopilotShells } from '../../../src/agents/copilot-background-shells';

const session = (list: (() => Promise<unknown>) | undefined) => ({ rpc: list ? { tasks: { list } } : {} }) as never;

describe('listRunningCopilotShells', () => {
    it('returns running shell tasks that report a pid, described by description or command', async () => {
        const shells = await listRunningCopilotShells(session(async () => ({
            tasks: [
                { type: 'shell', id: 's1', status: 'running', description: 'Uninstall .NET', command: 'sudo rm -rf x', pid: 4242 },
                { type: 'shell', id: 's2', status: 'running', description: '  ', command: 'npm run dev', pid: 4343 },
                { type: 'shell', id: 's3', status: 'completed', description: 'done', command: 'true', pid: 1 },
                { type: 'shell', id: 's4', status: 'running', description: 'no pid', command: 'x' },
                { type: 'agent', id: 'a1', status: 'running', description: 'subagent' },
            ],
        })));
        expect(shells).toEqual([
            { id: 's1', type: 'shell', pid: 4242, description: 'Uninstall .NET' },
            { id: 's2', type: 'shell', pid: 4343, description: 'npm run dev' },
        ]);
    });

    it('returns [] when the session has no tasks RPC, the RPC fails, or it does not answer in time', async () => {
        expect(await listRunningCopilotShells(session(undefined))).toEqual([]);
        expect(await listRunningCopilotShells(session(async () => { throw new Error('unknown method'); }))).toEqual([]);
        vi.useFakeTimers();
        try {
            const pending = listRunningCopilotShells(session(() => new Promise(() => {})), 50);
            await vi.advanceTimersByTimeAsync(60);
            expect(await pending).toEqual([]);
        } finally {
            vi.useRealTimers();
        }
    });
});

describe('abortWithShells (Stop ends the session\'s shell commands)', () => {
    const alive = (pid: number) => {
        try { process.kill(pid, 0); return true; } catch { return false; }
    };
    const waitFor = async (check: () => boolean, ms: number) => {
        const end = Date.now() + ms;
        while (Date.now() < end) {
            if (check()) return true;
            await new Promise(resolve => setTimeout(resolve, 50));
        }
        return check();
    };

    it.skipIf(process.platform === 'win32')('captures the running shell, aborts, then ends what the CLI left', async () => {
        const { spawn } = await import('child_process');
        const shell = spawn('sh', ['-c', 'sleep 300 & wait'], { stdio: 'ignore' });
        const other = spawn('sleep', ['300'], { stdio: 'ignore' });
        try {
            await new Promise(resolve => setTimeout(resolve, 200));
            const session = { rpc: { tasks: { list: async () => ({ tasks: [{ id: 't1', type: 'shell', status: 'running', pid: shell.pid }] }) } } };
            const order: string[] = [];
            const result = await abortWithShells(session, async () => { order.push('abort'); return 'done'; });
            expect(result).toBe('done');
            expect(order).toEqual(['abort']);
            expect(await waitFor(() => !alive(shell.pid!) || shell.exitCode !== null || shell.signalCode !== null, 5000)).toBe(true);
            expect(alive(other.pid!)).toBe(true);
        } finally {
            shell.kill('SIGKILL');
            other.kill('SIGKILL');
        }
    }, 15000);

    it('still aborts when the session cannot list its tasks', async () => {
        const failing = { rpc: { tasks: { list: async () => { throw new Error('boom'); } } } };
        await expect(abortWithShells(failing, async () => 7)).resolves.toBe(7);
        await expect(abortWithShells({}, async () => 8)).resolves.toBe(8);
        await expect(abortWithShells({}, async () => { throw new Error('abort failed'); })).rejects.toThrow('abort failed');
    });
});
