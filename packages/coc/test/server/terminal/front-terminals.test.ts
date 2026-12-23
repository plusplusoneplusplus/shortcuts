import { PassThrough } from 'stream';
import { describe, expect, it, vi } from 'vitest';
import { createFrontTerminalOps, createFrontTerminalSocket, terminalFrontRegistration } from '../../../src/server/terminal/front-terminals';
import { TerminalOpError } from '../../../src/server/terminal/terminal-ops';
import { createMockProcessStore } from '../../helpers/mock-process-store';

describe('terminals that coc-server owns', () => {
    it('asks coc-server and hands refusals on', async () => {
        const answers: Record<string, unknown> = {
            list: { value: [{ id: 't1' }] },
            'has-any': { value: true },
            restart: { error: { kind: 'running', message: 'Terminal session is still running: t1' } },
        };
        const call = vi.fn(async (_store: string, op: string) => answers[op] as never);
        const ops = createFrontTerminalOps({ call });
        expect(await ops.list('ws')).toEqual([{ id: 't1' }]);
        expect(await ops.hasAny('ws')).toBe(true);
        const refused = await ops.restart('ws', 't1').catch(error => error);
        expect(refused).toBeInstanceOf(TerminalOpError);
        expect(refused).toMatchObject({ kind: 'running', message: 'Terminal session is still running: t1' });
        expect(call.mock.calls.at(-1)).toEqual(['terminals', 'restart', { repoId: 'ws', id: 't1' }]);
    });

    it('hands sockets on and ends them when the server closes', async () => {
        const upgrade = vi.fn();
        const sockets = createFrontTerminalSocket({ upgrade });
        const [gone, open] = [new PassThrough(), new PassThrough()];
        const head = Buffer.alloc(0);
        for (const socket of [gone, open]) {sockets.handleUpgrade({} as never, socket, head);}
        expect(upgrade).toHaveBeenLastCalledWith('terminal', {}, open, head);
        gone.destroy();
        sockets.closeAll();
        expect(open.destroyed).toBe(true);
    });

    it('says where a repo is', async () => {
        const store = createMockProcessStore();
        vi.mocked(store.getWorkspaces).mockResolvedValue([{ id: 'ws', name: 'Repo', rootPath: '/repo' }]);
        const query = terminalFrontRegistration({ dataDir: '/data', store, terminalsEnabled: true }).queries!['terminal-context'];
        expect(await query({ repoId: 'ws' })).toEqual({ enabled: true, dataDir: '/data', rootPath: '/repo' });
        expect(await query({ repoId: 'none' })).toEqual({ enabled: true, dataDir: '/data', rootPath: undefined });
    });
});
