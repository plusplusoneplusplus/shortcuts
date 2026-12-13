import * as http from 'http';
import type { AddressInfo } from 'net';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Code } from '@connectrpc/connect';
import { SandboxCapacityState, SandboxPullRequestOutcome, SandboxService, SandboxState, RemoteServerKind, RemoteServerService, RemoteServerStatus, createCocClient, createCocTransport } from '@plusplusoneplusplus/coc-api';
import { createRpcHandler } from '../../src/server/rpc/rpc-handler';
import { registerSandboxService } from '../../src/server/rpc/sandbox-service';
import { registerRemoteServerService } from '../../src/server/rpc/remote-server-service';

/** Canned REST answers keyed by `METHOD path?query`; anything else is a 404. */
type Routes = Record<string, { status?: number; json: unknown }>;

describe('Connect RPC: SandboxService and RemoteServerService', () => {
    let routes: Routes;
    let requests: { method: string; url: string; body: unknown }[];
    let restServer: http.Server;
    let rpcServer: http.Server;
    let baseUrl: string;

    beforeEach(async () => {
        routes = {};
        requests = [];
        restServer = http.createServer((req, res) => {
            let body = '';
            req.on('data', c => { body += c; });
            req.on('end', () => {
                requests.push({ method: req.method ?? '', url: req.url ?? '', body: body ? JSON.parse(body) : undefined });
                const hit = routes[`${req.method} ${req.url}`];
                const text = typeof hit?.json === 'string';
                res.writeHead(hit?.status ?? (hit ? 200 : 404), { 'content-type': text ? 'text/plain' : 'application/json' });
                res.end(text ? hit!.json as string : JSON.stringify(hit ? hit.json : { error: 'Workspace not found' }));
            });
        });
        await new Promise<void>(resolve => restServer.listen(0, '127.0.0.1', resolve));
        const restUrl = `http://127.0.0.1:${(restServer.address() as AddressInfo).port}`;
        const handleRpc = createRpcHandler(router => {
            registerSandboxService(router, { getLocalBaseUrl: () => restUrl });
            registerRemoteServerService(router, { getLocalBaseUrl: () => restUrl });
        });
        rpcServer = http.createServer((req, res) => { if (!handleRpc(req, res)) { res.writeHead(404); res.end(); } });
        await new Promise<void>(resolve => rpcServer.listen(0, '127.0.0.1', resolve));
        baseUrl = `http://127.0.0.1:${(rpcServer.address() as AddressInfo).port}`;
    });

    afterEach(async () => {
        for (const server of [rpcServer, restServer]) {
            server.closeAllConnections();
            await new Promise<void>(resolve => server.close(() => resolve()));
        }
    });

    const sandboxes = () => createCocClient(SandboxService, createCocTransport({ baseUrl }));
    const servers = () => createCocClient(RemoteServerService, createCocTransport({ baseUrl }));

    const row = {
        id: 'abc123', title: 'Fix export', status: 'parked', branch: 'claude/fix', repos: ['shortcuts'], availableRepos: ['coc-ios'],
        usedBy: { local: false, server: 'mac-id', serverLabel: 'Mac', projectId: 'p1' },
        chats: [{ processId: 'c1', title: 'Fix', status: 'running', pendingAskUserCount: 1, activityAt: '2026-12-13T06:00:00.000Z' }],
        pullRequests: [{ name: 'shortcuts', url: 'https://example.test/pr/1' }],
        sizeBytes: 1234, createdAt: '2026-12-13T05:00:00.000Z', activityAt: '2026-12-13T06:00:00.000Z', parkedAt: '2026-12-13T06:10:00.000Z',
    };

    it('lists sandboxes from the overview', async () => {
        routes['GET /api/sandboxes/overview'] = { json: { sandboxes: [row] } };
        const [s] = (await sandboxes().listSandboxes({})).sandboxes;
        expect(s).toMatchObject({
            id: 'abc123', state: SandboxState.PARKED, repos: ['shortcuts'], availableRepos: ['coc-ios'], local: false,
            serverId: 'mac-id', serverLabel: 'Mac', projectId: 'p1', sizeBytes: 1234n,
        });
        expect(s.chats[0]).toMatchObject({ chatId: 'c1', waitingOnYou: true, status: 'running' });
        expect(s.pullRequests[0]).toMatchObject({ repo: 'shortcuts', url: 'https://example.test/pr/1' });
        expect(s.parkedAt?.seconds).toBe(BigInt(Date.parse(row.parkedAt) / 1000));
    });

    it('maps capacity, and restores, adds a repo, opens PRs and deletes through REST', async () => {
        routes['GET /api/sandboxes/status'] = { json: {
            version: 1, state: 'low-disk', enabled: true, capacity: { max: 5, active: 2, preparing: 1, parked: 3 },
            perRepo: { default: 2, usage: [] }, disk: { location: '/s', freeBytes: 10, minFreeBytes: 20, cacheBytes: 0 }, cachedRepos: [], auth: [],
        } };
        expect(await sandboxes().getSandboxCapacity({})).toMatchObject({
            state: SandboxCapacityState.LOW_DISK, max: 5, active: 2, preparing: 1, parked: 3, maxPerRepo: 2, freeBytes: 10n, minFreeBytes: 20n,
        });
        routes['GET /api/sandboxes/overview'] = { json: { sandboxes: [{ ...row, status: 'ready' }] } };
        routes['POST /api/sandboxes/abc123/restore'] = { json: { sandbox: {} } };
        expect((await sandboxes().restoreSandbox({ id: 'abc123' })).sandbox?.state).toBe(SandboxState.READY);
        routes['POST /api/sandboxes/abc123/repos'] = { status: 201, json: { sandbox: {}, repo: {} } };
        await sandboxes().addSandboxRepo({ id: 'abc123', repo: 'coc-ios' });
        expect(requests.at(-2)).toMatchObject({ method: 'POST', url: '/api/sandboxes/abc123/repos', body: { repo: 'coc-ios' } });
        routes['POST /api/sandboxes/abc123/pr'] = { json: { sandbox: {}, results: [
            { name: 'shortcuts', outcome: 'created', url: 'u' }, { name: 'coc-ios', outcome: 'uncommitted', error: 'dirty' },
        ] } };
        const { results } = await sandboxes().createSandboxPullRequests({ id: 'abc123' });
        expect(results.map(r => [r.repo, r.outcome, r.error])).toEqual([
            ['shortcuts', SandboxPullRequestOutcome.CREATED, ''], ['coc-ios', SandboxPullRequestOutcome.UNCOMMITTED, 'dirty'],
        ]);
        routes['DELETE /api/sandboxes/abc123?force=true'] = { json: { sandbox: {} } };
        await sandboxes().deleteSandbox({ id: 'abc123', force: true });
        routes['DELETE /api/sandboxes/abc123'] = { status: 409, json: { error: 'chats still run' } };
        await expect(sandboxes().deleteSandbox({ id: 'abc123' })).rejects.toMatchObject({ code: Code.FailedPrecondition });
        await expect(sandboxes().restoreSandbox({ id: '../x' })).rejects.toMatchObject({ code: Code.InvalidArgument });
    });

    const ssh = { id: 'vm', label: 'VM', kind: 'ssh', host: 'vm-alias', localPort: 4001, addedAt: 1, updatedAt: 1, status: 'online', effectiveUrl: 'http://127.0.0.1:4001', lastChecked: 1_700_000_000_000 };

    it('lists, adds, tests and updates remote servers', async () => {
        routes['GET /api/servers'] = { json: [ssh, { id: 'dt', label: 'Tunnel', kind: 'devtunnel', tunnelId: 't1', addedAt: 1, updatedAt: 1 }] };
        const { servers: list } = await servers().listRemoteServers({});
        expect(list.map(s => [s.id, s.kind, s.address, s.status])).toEqual([
            ['vm', RemoteServerKind.SSH, 'vm-alias', RemoteServerStatus.ONLINE], ['dt', RemoteServerKind.DEV_TUNNEL, 't1', RemoteServerStatus.IDLE],
        ]);
        expect(list[0].lastCheckedAt?.seconds).toBe(1_700_000_000n);

        routes['POST /api/servers'] = { status: 201, json: { id: 'u1', label: 'Box', kind: 'url', url: 'http://box:4000', addedAt: 1, updatedAt: 1 } };
        expect((await servers().addRemoteServer({ kind: RemoteServerKind.URL, label: 'Box', address: 'http://box:4000' })).server?.address).toBe('http://box:4000');
        expect(requests.at(-1)?.body).toEqual({ kind: 'url', label: 'Box', url: 'http://box:4000' });
        await expect(servers().addRemoteServer({ label: 'x', address: 'y' })).rejects.toMatchObject({ code: Code.InvalidArgument });

        routes['POST /api/servers/test'] = { json: { serverId: '', status: 'offline', kind: 'ssh', lastChecked: 1, error: 'refused' } };
        expect(await servers().testRemoteServer({ kind: RemoteServerKind.SSH, address: 'h', localPort: 4100 })).toMatchObject({ online: false, error: 'refused' });
        expect(requests.at(-1)?.body).toMatchObject({ kind: 'ssh', host: 'h', localPort: 4100 });

        routes['PATCH /api/servers/vm'] = { json: { ...ssh, label: 'Big VM', host: 'new-alias' } };
        const updated = await servers().updateRemoteServer({ server: { id: 'vm', label: 'Big VM', address: 'new-alias' }, updateMask: { paths: ['label', 'address'] } });
        expect(updated.server).toMatchObject({ label: 'Big VM', address: 'new-alias' });
        expect(requests.at(-1)?.body).toEqual({ label: 'Big VM', kind: 'ssh', host: 'new-alias' });
        await expect(servers().updateRemoteServer({ server: { id: 'vm' }, updateMask: { paths: ['kind'] } })).rejects.toMatchObject({ code: Code.InvalidArgument });
    });

    it('connects, disconnects, restarts and removes', async () => {
        routes['GET /api/servers'] = { json: [ssh] };
        routes['POST /api/servers/vm/connect'] = { json: { serverId: 'vm', kind: 'ssh', status: 'online' } };
        expect((await servers().connectRemoteServer({ id: 'vm' })).server).toMatchObject({ status: RemoteServerStatus.ONLINE, effectiveUrl: 'http://127.0.0.1:4001' });
        routes['POST /api/servers/vm/disconnect'] = { json: { serverId: 'vm', kind: 'ssh', status: 'idle' } };
        await servers().disconnectRemoteServer({ id: 'vm' });
        routes['POST /api/servers/vm/restart'] = { status: 502, json: { error: 'Failed to restart' } };
        await expect(servers().restartRemoteServer({ id: 'vm' })).rejects.toMatchObject({ code: Code.Unavailable });
        routes['DELETE /api/servers/vm'] = { json: { ok: true } };
        await servers().removeRemoteServer({ id: 'vm' });
        await expect(servers().connectRemoteServer({ id: 'gone' })).rejects.toMatchObject({ code: Code.NotFound });
    });

    it('reconnects, reads health, restarts with a message, and keeps identity and dates', async () => {
        routes['GET /api/servers'] = { json: [{ ...ssh, serverIdentity: 'vm-id', addedAt: 1_700_000_000_000, updatedAt: 1_700_000_100_000 }] };
        const { servers: list } = await servers().listRemoteServers({});
        expect(list[0].serverIdentity).toBe('vm-id');
        expect(list[0].addedAt?.seconds).toBe(1_700_000_000n);
        expect(list[0].updatedAt?.seconds).toBe(1_700_000_100n);

        routes['POST /api/servers/vm/reconnect'] = { json: { serverId: 'vm', kind: 'ssh', status: 'online' } };
        expect((await servers().reconnectRemoteServer({ id: 'vm' })).server?.id).toBe('vm');
        expect(requests.some(r => r.method === 'POST' && r.url === '/api/servers/vm/reconnect')).toBe(true);

        routes['GET /api/servers/vm/health'] = { json: {
            serverId: 'vm', status: 'online', kind: 'ssh', effectiveUrl: 'http://127.0.0.1:4001', version: '1.2.0', commit: 'abc', serverName: 'vm-host',
            serverIdentity: 'vm-id', uptime: 3725.6, processCount: 7, localPort: 4001, lastChecked: 1_700_000_200_000,
        } };
        const { health } = await servers().getRemoteServerHealth({ id: 'vm' });
        expect(health).toMatchObject({ serverId: 'vm', online: true, kind: RemoteServerKind.SSH, version: '1.2.0', commit: 'abc', serverName: 'vm-host', serverIdentity: 'vm-id', uptimeSeconds: 3725n, processCount: 7, localPort: 4001 });

        routes['POST /api/servers/vm/restart'] = { json: { ok: true, message: 'Restart requested' } };
        expect((await servers().restartRemoteServer({ id: 'vm' })).message).toBe('Restart requested');

        routes['POST /api/servers/test'] = { json: { serverId: '', status: 'online', kind: 'url', version: '1.3.0', uptime: 10, lastChecked: 1 } };
        const tested = await servers().testRemoteServer({ kind: RemoteServerKind.URL, address: 'http://box:4000' });
        expect(tested.health).toMatchObject({ online: true, version: '1.3.0', uptimeSeconds: 10n });
    });
});
