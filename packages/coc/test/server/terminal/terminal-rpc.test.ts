/**
 * Terminal session management over ServerService:
 * - ListTerminals (list sessions, unknown repo, terminals off)
 * - DeleteTerminal (kill, not found, unknown repo)
 * - RestartTerminal (respawn, still running, not found)
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as http from 'http';
import type { AddressInfo } from 'net';
import { Code, ConnectError } from '@connectrpc/connect';
import { ServerService, createCocClient, createCocTransport } from '@plusplusoneplusplus/coc-api';
import type { ProcessStore } from '@plusplusoneplusplus/forge';
import { createRpcHandler } from '../../../src/server/rpc/rpc-handler';
import { registerServerService } from '../../../src/server/rpc/server-service';
import { createTerminalOps } from '../../../src/server/terminal/terminal-ops';
import type { TerminalSessionManager } from '../../../src/server/terminal/terminal-session-manager';
import { TerminalSessionRunningError } from '../../../src/server/terminal/terminal-session-manager';
import { createMockProcessStore } from '../../helpers/mock-process-store';

// ── Helpers ───────────────────────────────────────────────────────────────────

const WORKSPACE = { id: 'ws-test-1', name: 'Test Workspace', rootPath: '/tmp/test-ws' };

type MockSession = ReturnType<typeof makeSession>;

function makeMockSessionManager(options?: {
    sessions?: MockSession[];
    destroyResult?: boolean;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    restartSession?: (...args: any[]) => any;
}): TerminalSessionManager {
    const sessions = options?.sessions ?? [];
    return {
        getSessionsByWorkspace: vi.fn((wsId: string) =>
            sessions.filter(s => s.workspaceId === wsId),
        ),
        getSession: vi.fn((id: string) => sessions.find(s => s.id === id)),
        hydrateWorkspace: vi.fn(),
        restartSession: vi.fn(options?.restartSession ?? (() => ({
            session: makeSession({ id: 'sess-restarted' }),
            cwdFallback: false,
        }))),
        destroySession: vi.fn(() => options?.destroyResult ?? true),
        destroyAll: vi.fn(),
        size: sessions.length,
        liveSize: sessions.filter(s => s.status === 'running').length,
        isAvailable: vi.fn().mockReturnValue(true),
    } as unknown as TerminalSessionManager;
}

function makeSession(overrides?: Partial<{
    id: string; workspaceId: string; cols: number; rows: number;
    createdAt: number; lastActivity: number; status: 'running' | 'exited';
    cwd: string; title: string; exitedAt: number; exitCode: number;
}>) {
    const status = overrides?.status ?? 'running';
    return {
        id: overrides?.id ?? 'sess-1',
        workspaceId: overrides?.workspaceId ?? WORKSPACE.id,
        cols: overrides?.cols ?? 80,
        rows: overrides?.rows ?? 24,
        createdAt: overrides?.createdAt ?? 1000,
        lastActivity: overrides?.lastActivity ?? 2000,
        status,
        cwd: overrides?.cwd ?? '/tmp/test-ws',
        title: overrides?.title ?? 'bash',
        exitedAt: overrides?.exitedAt,
        exitCode: overrides?.exitCode,
        pty: status === 'running' ? { pid: 12345 } : null,
    };
}

// ── RPC Server Setup ──────────────────────────────────────────────────────────

let server: http.Server | undefined;
type Client = ReturnType<typeof createCocClient<typeof ServerService>>;

async function start(store: ProcessStore, getManager: () => TerminalSessionManager | undefined): Promise<Client> {
    const handleRpc = createRpcHandler(router => registerServerService(router, {
        getName: () => 'devbox', version: '1.0.0', identity: 'id', startedAt: new Date(),
        terminals: createTerminalOps(store, getManager),
    }));
    server = http.createServer((req, res) => {
        if (!handleRpc(req, res)) { res.writeHead(404); res.end(); }
    });
    await new Promise<void>(resolve => server!.listen(0, '127.0.0.1', () => resolve()));
    const baseUrl = `http://127.0.0.1:${(server!.address() as AddressInfo).port}`;
    return createCocClient(ServerService, createCocTransport({ baseUrl }));
}

async function failure(work: Promise<unknown>): Promise<ConnectError> {
    try {
        await work;
    } catch (err) {
        return ConnectError.from(err);
    }
    throw new Error('expected the call to fail');
}

// ── Tests ─────────────────────────────────────────────────────────────────────

describe('Terminal RPCs', () => {
    let store: ReturnType<typeof createMockProcessStore>;

    beforeEach(() => {
        store = createMockProcessStore();
        (store.getWorkspaces as ReturnType<typeof vi.fn>).mockResolvedValue([WORKSPACE]);
    });

    afterEach(async () => {
        await new Promise<void>(resolve => (server ? server.close(() => resolve()) : resolve()));
        server = undefined;
    });

    describe('ListTerminals', () => {
        it('lists the repo sessions', async () => {
            const mgr = makeMockSessionManager({ sessions: [makeSession({ id: 'sess-a' }), makeSession({ id: 'sess-b', status: 'exited', exitedAt: 3000, exitCode: 0 })] });
            const client = await start(store, () => mgr);
            const { terminals } = await client.listTerminals({ repoId: WORKSPACE.id });
            expect(terminals.map(t => t.id)).toEqual(['sess-a', 'sess-b']);
            expect(terminals[0]).toMatchObject({ repoId: WORKSPACE.id, cols: 80, rows: 24, status: 'running', pid: 12345, cwd: '/tmp/test-ws', title: 'bash' });
            expect(terminals[0].exitCode).toBeUndefined();
            expect(terminals[1]).toMatchObject({ status: 'exited', pid: 0, exitCode: 0 });
            expect(terminals[1].exitedAt).toBeDefined();
        });

        it('lists none while terminals are off', async () => {
            const client = await start(store, () => undefined);
            expect((await client.listTerminals({ repoId: WORKSPACE.id })).terminals).toEqual([]);
        });

        it('answers NOT_FOUND for an unknown repo', async () => {
            const client = await start(store, () => makeMockSessionManager());
            expect((await failure(client.listTerminals({ repoId: 'nonexistent-ws' }))).code).toBe(Code.NotFound);
        });
    });

    describe('DeleteTerminal', () => {
        it('kills the session', async () => {
            const mgr = makeMockSessionManager({ destroyResult: true });
            const client = await start(store, () => mgr);
            await client.deleteTerminal({ repoId: WORKSPACE.id, id: 'sess-1' });
            expect(mgr.destroySession).toHaveBeenCalledWith('sess-1');
        });

        it('answers NOT_FOUND for an unknown session, repo or with terminals off', async () => {
            let client = await start(store, () => makeMockSessionManager({ destroyResult: false }));
            expect((await failure(client.deleteTerminal({ repoId: WORKSPACE.id, id: 'nope' }))).code).toBe(Code.NotFound);
            expect((await failure(client.deleteTerminal({ repoId: 'nonexistent-ws', id: 'sess-1' }))).code).toBe(Code.NotFound);
            await new Promise<void>(resolve => server!.close(() => resolve()));
            client = await start(store, () => undefined);
            expect((await failure(client.deleteTerminal({ repoId: WORKSPACE.id, id: 'sess-1' }))).code).toBe(Code.NotFound);
        });
    });

    describe('RestartTerminal', () => {
        it('respawns an exited session', async () => {
            const mgr = makeMockSessionManager({ sessions: [makeSession({ id: 'sess-dead', status: 'exited', exitedAt: 5000, exitCode: 0 })] });
            const client = await start(store, () => mgr);
            const res = await client.restartTerminal({ repoId: WORKSPACE.id, id: 'sess-dead' });
            expect(res.terminal).toMatchObject({ id: 'sess-restarted', status: 'running' });
            expect(res.notice).toBe('');
            expect(mgr.restartSession).toHaveBeenCalledWith('sess-dead', WORKSPACE.rootPath);
        });

        it('says when the recorded directory was gone', async () => {
            const mgr = makeMockSessionManager({
                sessions: [makeSession({ id: 'sess-dead', status: 'exited' })],
                restartSession: () => ({ session: makeSession({ id: 'sess-new' }), cwdFallback: true }),
            });
            const client = await start(store, () => mgr);
            expect((await client.restartTerminal({ repoId: WORKSPACE.id, id: 'sess-dead' })).notice).toContain(WORKSPACE.rootPath);
        });

        it('answers FAILED_PRECONDITION while the session still runs', async () => {
            const mgr = makeMockSessionManager({
                sessions: [makeSession({ id: 'sess-live' })],
                restartSession: () => { throw new TerminalSessionRunningError('sess-live'); },
            });
            const client = await start(store, () => mgr);
            const err = await failure(client.restartTerminal({ repoId: WORKSPACE.id, id: 'sess-live' }));
            expect(err.code).toBe(Code.FailedPrecondition);
            expect(err.rawMessage).toContain('still running');
        });

        it('passes the create-path error through when the native PTY is unavailable', async () => {
            const mgr = makeMockSessionManager({
                sessions: [makeSession({ id: 'sess-dead', status: 'exited' })],
                restartSession: () => { throw new Error('Terminal is not available: native PTY not loaded'); },
            });
            const client = await start(store, () => mgr);
            expect((await failure(client.restartTerminal({ repoId: WORKSPACE.id, id: 'sess-dead' }))).code).toBe(Code.Internal);
        });

        it('answers NOT_FOUND for an unknown session or with terminals off', async () => {
            let client = await start(store, () => makeMockSessionManager({ sessions: [] }));
            expect((await failure(client.restartTerminal({ repoId: WORKSPACE.id, id: 'nope' }))).code).toBe(Code.NotFound);
            await new Promise<void>(resolve => server!.close(() => resolve()));
            client = await start(store, () => undefined);
            expect((await failure(client.restartTerminal({ repoId: WORKSPACE.id, id: 'sess-1' }))).code).toBe(Code.NotFound);
        });
    });
});
