import { describe, it, expect, vi } from 'vitest';
import { listRunningCopilotShells } from '../../src/copilot-background-shells';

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
