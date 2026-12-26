import { describe, it, expect, vi } from 'vitest';
import { createRouterTransport } from '@connectrpc/connect';
import { createCocClient, SandboxService } from '@plusplusoneplusplus/coc-api';
import type { SandboxInfo, SandboxOverviewRow } from '@plusplusoneplusplus/coc-shared/coc';
import { createSandboxActions } from '../../../src/server/servers/sandbox-actions';
import { createManageSandboxTool } from '../../../src/server/llm-tools/manage-sandbox-tool';
import { registerSandboxHost } from '../../helpers/sandbox-host-rpc';
import { createRpcHandler } from '../../../src/server/rpc/rpc-handler';
import { registerPeerRpc, type PeerRpcCall } from '../../../src/server/peers/peer-rpc';
import { SandboxError } from '../../../src/server/sandboxes/sandbox-service';

const NOW = '2026-12-15T10:00:00.000Z';

function info(id: string, status: SandboxInfo['status'] = 'ready'): SandboxInfo {
    return {
        id, title: `Sandbox ${id}`, status, workspaceId: `sandbox-${id}`, rootPath: `/data/sandboxes/${id}`, branch: `coc/${id}`,
        repos: [{ url: 'https://github.com/acme/app', name: 'app', path: `/data/sandboxes/${id}/app`, readOnly: false }],
        origin: { server: 'mac-id', project: 'proj1' }, createdAt: NOW, updatedAt: NOW,
    } as SandboxInfo;
}

function row(id: string, extra: Partial<SandboxOverviewRow> = {}): SandboxOverviewRow {
    return {
        id, title: `Sandbox ${id}`, status: 'ready', branch: `coc/${id}`, repos: ['app'],
        usedBy: { local: false, server: 'mac-id', serverLabel: 'Mac', projectId: 'proj1' },
        chats: [
            { processId: 'p1', status: 'running' },
            { processId: 'p2', status: 'completed', pendingAskUserCount: 2 },
        ],
        pullRequests: [{ name: 'app', url: 'https://github.com/acme/app/pull/7' }],
        sizeBytes: 3 * 1024 ** 3, createdAt: NOW, activityAt: NOW,
        ...extra,
    } as SandboxOverviewRow;
}

/** A SandboxService host double behind a stand-in for its RPCs, in process. */
function localHost(check = { running: [], waiting: [], repos: [] } as any) {
    const host = {
        enabled: true,
        overview: vi.fn(async () => [row('sb1'), row('sb2', { status: 'parked', chats: [], pullRequests: [], sizeBytes: 0 })]),
        get: vi.fn(async (id: string) => info(id)),
        closeCheck: vi.fn(async () => check),
        remove: vi.fn(async (id: string, opts: { force?: boolean }) => {
            if (opts.force === undefined) {throw new Error('force must be passed');}
            return info(id, 'removed');
        }),
        park: vi.fn(async (id: string) => info(id, 'parked')),
    };
    return host;
}

function remotes(status = 'online') {
    return { list: () => [{ id: 'box', label: 'ubuntu-arm', kind: 'devtunnel', status, serverIdentity: 'box-id', effectiveUrl: 'http://127.0.0.1:9999' }] as any };
}

/** This server's own service, which coc-server answers. */
const clientOf = (host: ReturnType<typeof localHost>) =>
    createCocClient(SandboxService, createRouterTransport(routes => registerSandboxHost(routes, { host: host as any })));

/** The channel to a server whose sandboxes `host` has; `asked` gets the peer of each call. */
function peersTo(host: ReturnType<typeof localHost>, asked: string[]) {
    const router = createRpcHandler(routes => registerSandboxHost(routes, { host: host as any })).router();
    let serve!: (event: any) => Promise<unknown>;
    registerPeerRpc({ on: (_type: string, handler: any) => { serve = handler; } } as any, () => router);
    return { request: (async (peer: string, _type: string, payload: PeerRpcCall) => {
        asked.push(`${peer} ${payload.path}`);
        return serve({ from: 'mac-id', dialedIn: true, payload });
    }) as any };
}

describe('manage_sandbox', () => {
    it('lists the sandboxes on this server through its own SandboxService', async () => {
        const host = localHost();
        const manage = createSandboxActions({ localClient: () => clientOf(host) });
        const result = await manage({ server: 'local', action: 'list' });
        expect(result).toEqual({
            server: 'local', action: 'list', sandboxes: [
                {
                    id: 'sb1', title: 'Sandbox sb1', state: 'ready', usedBy: 'Mac', project: 'proj1', branch: 'coc/sb1', repos: ['app'],
                    chats: { total: 2, running: 1, waiting: 1 }, pullRequests: [{ repo: 'app', url: 'https://github.com/acme/app/pull/7' }],
                    sizeGb: 3, activityAt: NOW,
                },
                { id: 'sb2', title: 'Sandbox sb2', state: 'parked', usedBy: 'Mac', project: 'proj1', branch: 'coc/sb2', repos: ['app'], chats: { total: 0, running: 0, waiting: 0 }, activityAt: NOW },
            ],
        });
    });

    it('deletes a sandbox with nothing to lose after checking it', async () => {
        const host = localHost();
        const manage = createSandboxActions({ localClient: () => clientOf(host) });
        const result = await manage({ action: 'delete', sandbox: 'sb1' });
        expect(result).toMatchObject({ server: 'local', action: 'delete', sandbox: { id: 'sb1', state: 'removed' } });
        expect(host.closeCheck).toHaveBeenCalledWith('sb1');
        expect(host.remove).toHaveBeenCalledWith('sb1', { force: false, purge: false });
    });

    it('refuses to delete without force when work would be lost, and lists the blockers', async () => {
        const host = localHost({
            running: [{ processId: 'p1', title: 'Fix CI', status: 'running' }],
            waiting: [{ processId: 'p2', questions: 1 }],
            repos: [{ name: 'app', uncommitted: true, unpushedCommits: 2 }],
        });
        const manage = createSandboxActions({ localClient: () => clientOf(host) });
        const result = await manage({ action: 'delete', sandbox: 'sb1' });
        expect(result).toMatchObject({
            server: 'local', action: 'delete', sandbox: 'sb1', refused: expect.stringContaining('force'),
            blockers: {
                running: [{ chatId: 'p1', title: 'Fix CI' }],
                waiting: [{ chatId: 'p2', questions: 1 }],
                repos: [{ name: 'app', uncommitted: true, unpushedCommits: 2 }],
            },
        });
        expect(host.remove).not.toHaveBeenCalled();

        await manage({ action: 'delete', sandbox: 'sb1', force: true });
        expect(host.remove).toHaveBeenCalledWith('sb1', { force: true, purge: false });
    });

    it('passes the host\'s refusal through (a running chat blocks even a forced delete)', async () => {
        const host = localHost();
        host.remove.mockRejectedValueOnce(new SandboxError(409, 'A chat in this sandbox is still running'));
        const manage = createSandboxActions({ localClient: () => clientOf(host) });
        await expect(manage({ action: 'delete', sandbox: 'sb1', force: true })).rejects.toThrow('still running');
    });

    it('closes (parks) a sandbox, stopping chats only with force', async () => {
        const host = localHost();
        const manage = createSandboxActions({ localClient: () => clientOf(host) });
        expect(await manage({ action: 'close', sandbox: 'sb1' })).toMatchObject({ action: 'close', sandbox: { id: 'sb1', state: 'parked' } });
        expect(host.park).toHaveBeenLastCalledWith('sb1', { stopChats: false });
        await manage({ action: 'close', sandbox: 'sb1', force: true });
        expect(host.park).toHaveBeenLastCalledWith('sb1', { stopChats: true });
    });

    it('calls a remote server\'s SandboxService over the event channel, by its identity', async () => {
        const host = localHost();
        const asked: string[] = [];
        const manage = createSandboxActions({ remoteServers: remotes(), peers: peersTo(host, asked) });
        expect(await manage({ server: 'box', action: 'delete', sandbox: 'sb9' })).toMatchObject({ server: 'box', sandbox: { id: 'sb9' } });
        expect(host.remove).toHaveBeenCalledWith('sb9', { force: false, purge: false });
        expect(await manage({ server: 'box', action: 'close', sandbox: 'sb9', force: true })).toMatchObject({ server: 'box', sandbox: { id: 'sb9', state: 'parked' } });
        expect(host.park).toHaveBeenCalledWith('sb9', { stopChats: true });
        expect((await manage({ server: 'box', action: 'list' }) as any).sandboxes).toHaveLength(2);
        expect(asked).toEqual(['GetSandbox', 'DeleteSandbox', 'UpdateSandbox', 'ListSandboxes'].map(method => `box-id /coc.v1.SandboxService/${method}`));
    });

    it('rejects bad input, unknown and offline servers, and older remotes clearly', async () => {
        const manage = createSandboxActions({ remoteServers: remotes('offline'), peers: { request: vi.fn() } });
        await expect(manage({ server: 'box', action: 'purge' })).rejects.toThrow('Unknown action');
        await expect(manage({ server: 'box', action: 'delete' })).rejects.toThrow('`sandbox` is required');
        await expect(manage({ server: 'box', action: 'delete', sandbox: '../x' })).rejects.toThrow('`sandbox` is required');
        await expect(manage({ server: 'nope', action: 'list' })).rejects.toThrow('No server "nope"');
        await expect(manage({ server: 'box', action: 'list' })).rejects.toThrow('reconnect it with update_remote_server');
        await expect(manage({ server: 'local', action: 'list' })).rejects.toThrow('no sandboxes');

        const older = createSandboxActions({ remoteServers: remotes(), peers: { request: vi.fn(async () => undefined) } });
        await expect(older({ server: 'box', action: 'list' })).rejects.toThrow('older CoC');
    });

    it('chat tool returns errors instead of throwing', async () => {
        const { tool } = createManageSandboxTool(createSandboxActions({}));
        expect(tool.name).toBe('manage_sandbox');
        expect(await (tool.handler as any)({ server: 'box', action: 'list' }, {})).toEqual({ error: expect.stringContaining('No server') });
    });
});
