/**
 * How ServerService answers for terminals: what a session looks like, the
 * codes of refusals, and a Node server without coc-server. What the terminals
 * do is tested where they run (coc-native's rust/server/tests/terminals.rs).
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as http from 'http';
import { once } from 'events';
import type { AddressInfo } from 'net';
import { WebSocket } from 'ws';
import { Code, ConnectError } from '@connectrpc/connect';
import { ServerService, createCocClient, createCocTransport } from '@plusplusoneplusplus/coc-api';
import { createRpcHandler } from '../../../src/server/rpc/rpc-handler';
import { registerServerService } from '../../../src/server/rpc/server-service';
import { createMissingTerminalOps, createMissingTerminalSockets, TerminalOpError, type TerminalOps } from '../../../src/server/terminal/terminal-ops';
import type { TerminalSessionInfo } from '../../../src/server/terminal/types';

const MISSING = /^Terminals need CoC's Rust server\. Restart CoC/;

let server: http.Server | undefined;
afterEach(async () => {
    server?.closeAllConnections();
    await new Promise<void>(resolve => (server ? server.close(() => resolve()) : resolve()));
    server = undefined;
});

async function start(terminals: TerminalOps) {
    const handleRpc = createRpcHandler(router => registerServerService(router, {
        getName: () => 'devbox', version: '1.0.0', identity: 'id', startedAt: new Date(), terminals,
    }));
    server = http.createServer((req, res) => {
        if (!handleRpc(req, res)) { res.writeHead(404); res.end(); }
    });
    await new Promise<void>(resolve => server!.listen(0, '127.0.0.1', () => resolve()));
    return createCocClient(ServerService, createCocTransport({ baseUrl: `http://127.0.0.1:${(server!.address() as AddressInfo).port}` }));
}

const failure = (work: Promise<unknown>) => work.then(() => { throw new Error('expected the call to fail'); }, (err: unknown) => ConnectError.from(err));

const session = (over: Partial<TerminalSessionInfo> = {}): TerminalSessionInfo => ({
    id: 't1', workspaceId: 'ws', cols: 80, rows: 24, createdAt: 1000, lastActivity: 2000, pid: 12345, status: 'running', cwd: '/repo', title: 'bash', ...over,
});

const ops = (over: Partial<TerminalOps>): TerminalOps => ({ ...createMissingTerminalOps(), ...over });

describe('Terminal RPCs', () => {
    it('lists live and exited sessions', async () => {
        const client = await start(ops({ list: async () => [session(), session({ id: 't2', status: 'exited', pid: null, exitedAt: 3000, exitCode: 0 })] }));
        const { terminals } = await client.listTerminals({ repoId: 'ws' });
        expect(terminals[0]).toMatchObject({ id: 't1', repoId: 'ws', cols: 80, rows: 24, status: 'running', pid: 12345, cwd: '/repo', title: 'bash' });
        expect(terminals[0].exitCode).toBeUndefined();
        expect(terminals[1]).toMatchObject({ id: 't2', status: 'exited', pid: 0, exitCode: 0 });
        expect(terminals[1].exitedAt).toBeDefined();
    });

    it('restarts with the notice, if there is one', async () => {
        const restart = vi.fn<TerminalOps['restart']>()
            .mockResolvedValueOnce({ session: session() })
            .mockResolvedValueOnce({ session: session(), notice: 'Previous directory is gone' });
        const client = await start(ops({ restart }));
        expect(await client.restartTerminal({ repoId: 'ws', id: 't0' })).toMatchObject({ terminal: { id: 't1' }, notice: '' });
        expect((await client.restartTerminal({ repoId: 'ws', id: 't0' })).notice).toBe('Previous directory is gone');
        expect(restart).toHaveBeenCalledWith('ws', 't0');
    });

    it('answers a code for each refusal', async () => {
        const client = await start(ops({
            list: async () => { throw new Error('broken'); },
            delete: async () => { throw new TerminalOpError('not-found', 'Terminal session not found'); },
            restart: async () => { throw new TerminalOpError('running', 'still running'); },
        }));
        expect((await failure(client.listTerminals({ repoId: 'ws' }))).code).toBe(Code.Internal);
        expect((await failure(client.deleteTerminal({ repoId: 'ws', id: 't1' }))).code).toBe(Code.NotFound);
        expect(await failure(client.restartTerminal({ repoId: 'ws', id: 't1' }))).toMatchObject({ code: Code.FailedPrecondition, rawMessage: 'still running' });
    });
});

describe('terminals of a Node server without coc-server', () => {
    it('says what is missing instead of answering an empty list', async () => {
        const client = await start(createMissingTerminalOps());
        for (const call of [client.listTerminals({ repoId: 'ws' }), client.deleteTerminal({ repoId: 'ws', id: 't1' }), client.restartTerminal({ repoId: 'ws', id: 't1' })]) {
            expect(await failure(call)).toMatchObject({ code: Code.FailedPrecondition, rawMessage: expect.stringMatching(MISSING) });
        }
    });

    it('tells a page that opens a terminal, then closes', async () => {
        const sockets = createMissingTerminalSockets();
        server = http.createServer().on('upgrade', (req, socket, head) => sockets.handleUpgrade(req, socket, head));
        await new Promise<void>(resolve => server!.listen(0, '127.0.0.1', () => resolve()));
        const page = new WebSocket(`ws://127.0.0.1:${(server.address() as AddressInfo).port}/ws/terminal?workspaceId=ws`);
        const closed = once(page, 'close');
        const [data] = await once(page, 'message');
        expect(JSON.parse(String(data))).toEqual({ type: 'terminal-error', sessionId: null, message: expect.stringMatching(MISSING) });
        expect((await closed)[0]).toBe(4001);
        sockets.closeAll();
    });
});
