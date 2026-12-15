import { EventEmitter } from 'events';
import * as fs from 'fs';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Code, createClient, createRouterTransport } from '@connectrpc/connect';
import { RemoteServerKind, RemoteServerService, RemoteServerStatus, createRemoteServerFacade } from '@plusplusoneplusplus/coc-api';
import { DevTunnelConnector, type DevTunnelChildProcess } from '../../src/server/servers/devtunnel-connector';
import { SshConnector } from '../../src/server/servers/ssh-connector';
import { createRemoteServers } from '../../src/server/servers/remote-servers';
import { registerRemoteServerService } from '../../src/server/rpc/remote-server-service';
import { RemoteServerStore } from '../../src/server/servers/remote-server-store';
import { SqliteProcessStore } from '@plusplusoneplusplus/forge';

class FakeChild extends EventEmitter implements DevTunnelChildProcess {
    killed = false;
    kill(): boolean {
        this.killed = true;
        return true;
    }
    override once(event: 'exit' | 'error', listener: (...args: any[]) => void): this {
        return super.once(event, listener);
    }
}

interface StartedServer {
    server: http.Server;
    baseUrl: string;
}

interface MockCocRequest {
    method: string;
    url: string;
    body: any;
}

function start(server: http.Server): Promise<StartedServer> {
    return new Promise((resolve, reject) => {
        server.on('error', reject);
        server.listen(0, '127.0.0.1', () => {
            const addr = server.address() as { port: number };
            resolve({ server, baseUrl: `http://127.0.0.1:${addr.port}` });
        });
    });
}

function stop(server: http.Server): Promise<void> {
    return new Promise(resolve => server.close(() => resolve()));
}

function readBody(req: http.IncomingMessage): Promise<any> {
    return new Promise((resolve, reject) => {
        const chunks: Buffer[] = [];
        req.on('data', chunk => chunks.push(Buffer.from(chunk)));
        req.on('end', () => {
            const text = Buffer.concat(chunks).toString('utf8');
            resolve(text ? JSON.parse(text) : undefined);
        });
        req.on('error', reject);
    });
}

function send(res: http.ServerResponse, status: number, body: unknown): void {
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(body));
}

describe('RemoteServerService', () => {
    let dataDir: string;
    let servers: http.Server[] = [];
    const topologyChanged = vi.fn();

    beforeEach(() => {
        dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'remote-servers-'));
        topologyChanged.mockReset();
    });

    afterEach(async () => {
        await Promise.all(servers.map(server => server.listening ? stop(server) : Promise.resolve()));
        servers = [];
        fs.rmSync(dataDir, { recursive: true, force: true });
        vi.restoreAllMocks();
    });

    function startApi(connector: DevTunnelConnector, sshConnector?: SshConnector) {
        const remoteServers = createRemoteServers({
            store: new RemoteServerStore(new SqliteProcessStore({ dbPath: ':memory:' }).getDatabase(), dataDir),
            connector,
            sshConnector,
            getLocalBaseUrl: () => undefined,
            requestTimeoutMs: 2_000,
            onTopologyChanged: topologyChanged,
        });
        return createClient(RemoteServerService, createRouterTransport(router => registerRemoteServerService(router, { remoteServers })));
    }

    async function listen(server: http.Server): Promise<string> {
        servers.push(server);
        return (await start(server)).baseUrl;
    }

    function startRemoteCoc(): Promise<string> {
        return listen(http.createServer((req, res) => {
            if (req.url === '/rpc/coc.v1.ServerService/GetServer') {
                send(res, 200, { server: {
                    name: 'remote-box', version: '1.2.3', commit: 'abc123', chatCount: '3',
                    startedAt: new Date(Date.now() - 12_000).toISOString(),
                } });
                return;
            }
            res.writeHead(404);
            res.end();
        }));
    }

    /** A CoC that answers GetServer and records GitService ExportPatch / Run calls (Connect JSON). */
    async function startGitCoc(label: string, answers: { exportPatch?: unknown; run?: unknown; runStatus?: number }) {
        const requests: MockCocRequest[] = [];
        const baseUrl = await listen(http.createServer(async (req, res) => {
            if (req.url === '/rpc/coc.v1.ServerService/GetServer') {
                send(res, 200, { server: { name: label, version: '1.0.0', commit: 'abc123', chatCount: '1' } });
                return;
            }
            const body = await readBody(req);
            requests.push({ method: req.method ?? '', url: req.url ?? '', body });
            if (req.url === '/rpc/coc.v1.GitService/ExportPatch' && answers.exportPatch) {send(res, 200, answers.exportPatch); return;}
            if (req.url === '/rpc/coc.v1.GitService/Run' && answers.run) {send(res, answers.runStatus ?? 200, answers.run); return;}
            send(res, 404, { code: 'not_found', message: `Not found: ${req.url}` });
        }));
        return { baseUrl, requests };
    }

    it('adds, lists, updates and removes URL and DevTunnel entries', async () => {
        const portListJson = JSON.stringify({
            ports: [{ portNumber: 4000, protocol: 'http', portUri: 'https://my-remote-coc-4000.usw2.devtunnels.ms' }],
        });
        const client = startApi(new DevTunnelConnector({
            commandRunner: async () => ({ stdout: portListJson, stderr: '' }),
            processStarter: () => new FakeChild(),
            healthChecker: async () => true,
            readinessPollMs: 1,
        }));

        const url = (await client.addRemoteServer({ kind: RemoteServerKind.URL, label: 'Lab', address: 'http://lab.example.com/' })).server!;
        expect(url).toMatchObject({ kind: RemoteServerKind.URL, label: 'Lab', address: 'http://lab.example.com', effectiveUrl: 'http://lab.example.com' });

        const tunnel = (await client.addRemoteServer({ kind: RemoteServerKind.DEV_TUNNEL, label: 'VM', address: 'my-remote-coc' })).server!;
        expect(tunnel).toMatchObject({
            kind: RemoteServerKind.DEV_TUNNEL, address: 'my-remote-coc', effectiveUrl: 'http://127.0.0.1:4000',
            localPort: 4000, publicUrl: 'https://my-remote-coc-4000.usw2.devtunnels.ms',
        });
        await expect(client.addRemoteServer({ label: 'x', address: 'y' })).rejects.toMatchObject({ code: Code.InvalidArgument });

        expect((await client.listRemoteServers({})).servers).toHaveLength(2);

        const updated = await client.updateRemoteServer({ server: { id: url.id, label: 'Lab 2' }, updateMask: { paths: ['label'] } });
        expect(updated.server?.label).toBe('Lab 2');
        await expect(client.updateRemoteServer({ server: { id: url.id }, updateMask: { paths: ['kind'] } })).rejects.toMatchObject({ code: Code.InvalidArgument });
        await expect(client.updateRemoteServer({ server: { id: 'gone', label: 'x' }, updateMask: { paths: ['label'] } })).rejects.toMatchObject({ code: Code.NotFound });

        await client.removeRemoteServer({ id: url.id });
        await expect(client.removeRemoteServer({ id: url.id })).rejects.toMatchObject({ code: Code.NotFound });
        expect((await client.listRemoteServers({})).servers).toHaveLength(1);
        expect(topologyChanged.mock.calls.filter(([, action]) => action !== 'connection')).toEqual([
            [url.id, 'added'],
            [tunnel.id, 'added'],
            [url.id, 'updated'],
            [url.id, 'removed'],
        ]);
    });

    it('tests URL entries and returns health without persisting', async () => {
        const remoteBase = await startRemoteCoc();
        const client = startApi(new DevTunnelConnector());

        const tested = await client.testRemoteServer({ kind: RemoteServerKind.URL, address: remoteBase });
        expect(tested).toMatchObject({ online: true, version: '1.2.3', serverName: 'remote-box' });
        expect(tested.health).toMatchObject({
            serverId: 'test', kind: RemoteServerKind.URL, online: true, effectiveUrl: remoteBase,
            version: '1.2.3', commit: 'abc123', uptimeSeconds: 12n, processCount: 3,
        });
        expect((await client.listRemoteServers({})).servers).toEqual([]);
    });

    it('uses the DevTunnel effective local URL for health', async () => {
        const remoteBase = await startRemoteCoc();
        const port = new URL(remoteBase).port;
        const portListJson = JSON.stringify({
            ports: [{ portNumber: Number(port), protocol: 'http', portUri: `https://my-remote-coc-${port}.usw2.devtunnels.ms` }],
        });
        const client = startApi(new DevTunnelConnector({
            commandRunner: async () => ({ stdout: portListJson, stderr: '' }),
            processStarter: () => new FakeChild(),
            healthChecker: async () => true,
            readinessPollMs: 1,
        }));

        const created = (await client.addRemoteServer({ kind: RemoteServerKind.DEV_TUNNEL, label: 'VM', address: 'my-remote-coc' })).server!;
        const { health } = await client.getRemoteServerHealth({ id: created.id });
        expect(health).toMatchObject({
            kind: RemoteServerKind.DEV_TUNNEL, online: true, effectiveUrl: remoteBase,
            localPort: Number(port), publicUrl: `https://my-remote-coc-${port}.usw2.devtunnels.ms`,
        });
        await expect(client.getRemoteServerHealth({ id: 'gone' })).rejects.toMatchObject({ code: Code.NotFound });
        await expect(client.getRemoteServerHealth({ id: '' })).rejects.toMatchObject({ code: Code.InvalidArgument });
    });

    it('surfaces the underlying connector error when the tunnel cannot resolve an endpoint', async () => {
        const client = startApi(new DevTunnelConnector({
            commandRunner: async () => {
                throw Object.assign(new Error('devtunnel not found'), { code: 'ENOENT' });
            },
            processStarter: () => new FakeChild(),
            healthChecker: async () => true,
            readinessPollMs: 1,
        }));

        const created = (await client.addRemoteServer({ kind: RemoteServerKind.DEV_TUNNEL, label: 'VM', address: 'my-remote-coc' })).server!;
        const { health } = await client.getRemoteServerHealth({ id: created.id });
        expect(health).toMatchObject({ kind: RemoteServerKind.DEV_TUNNEL, online: false, error: 'devtunnel CLI is not installed or not on PATH' });
    });

    it('rejects manual connect and disconnect for direct URL entries', async () => {
        const client = startApi(new DevTunnelConnector());
        const created = (await client.addRemoteServer({ kind: RemoteServerKind.URL, label: 'Lab', address: 'http://lab.example.com' })).server!;

        await expect(client.connectRemoteServer({ id: created.id })).rejects.toMatchObject({ code: Code.InvalidArgument });
        await expect(client.disconnectRemoteServer({ id: created.id })).rejects.toMatchObject({ code: Code.InvalidArgument });
        await expect(client.connectRemoteServer({ id: 'gone' })).rejects.toMatchObject({ code: Code.NotFound });
    });

    describe('url-kind runtime reachability', () => {
        it('reports a reachable URL server as online with its configured url as effectiveUrl', async () => {
            const remoteBase = await startRemoteCoc();
            const client = startApi(new DevTunnelConnector());

            // Adding probes reachability up front, so the answer already has the live status.
            const created = (await client.addRemoteServer({ kind: RemoteServerKind.URL, label: 'Reachable', address: remoteBase })).server!;
            expect(created).toMatchObject({ status: RemoteServerStatus.ONLINE, effectiveUrl: remoteBase });
            expect((await client.listRemoteServers({})).servers[0]).toMatchObject({ status: RemoteServerStatus.ONLINE, effectiveUrl: remoteBase });
        });

        it('reports an unreachable URL server as offline', async () => {
            const deadServer = http.createServer(() => {});
            const dead = await start(deadServer);
            await stop(deadServer);

            const client = startApi(new DevTunnelConnector());
            const created = (await client.addRemoteServer({ kind: RemoteServerKind.URL, label: 'Unreachable', address: dead.baseUrl })).server!;
            expect(created).toMatchObject({ kind: RemoteServerKind.URL, status: RemoteServerStatus.OFFLINE, effectiveUrl: dead.baseUrl });
            expect((await client.listRemoteServers({})).servers[0].status).toBe(RemoteServerStatus.OFFLINE);
        });
    });

    describe('TransferCommits', () => {
        const fullB = 'cba987654321cba987654321cba987654321cba9';
        const exported = {
            patch: 'From abc123def456 Mon Sep 17 00:00:00 2001\n',
            source: {
                repoId: 'source-ws', repoName: 'Source Repo', normalizedRemoteUrl: 'example.test/org/repo', repoSlug: 'org/repo',
                commits: [
                    { sha: 'abc123def456', subject: 'Move feature', author: 'Patch Author', authorEmail: 'patch-author@example.test' },
                    { sha: fullB, subject: 'Second move', author: 'Patch Author' },
                ],
            },
        };

        async function setup(run: unknown) {
            const source = await startGitCoc('source-coc', { exportPatch: exported });
            const target = await startGitCoc('target-coc', { run });
            const client = startApi(new DevTunnelConnector());
            const sourceServer = (await client.addRemoteServer({ kind: RemoteServerKind.URL, label: 'Source Server', address: source.baseUrl })).server!;
            const targetServer = (await client.addRemoteServer({ kind: RemoteServerKind.URL, label: 'Target Server', address: target.baseUrl })).server!;
            return { source, target, client, sourceServer, targetServer };
        }

        it('exports from one remote server and applies on another in one round trip each', async () => {
            const { source, target, client, sourceServer, targetServer } = await setup({ success: true, sha: 'def456abc789', targetBranch: 'main', appliedCount: 2 });

            const r = await client.transferCommits({
                sourceServerId: sourceServer.id, sourceRepoId: 'source-ws', shas: ['abc123def456', fullB],
                targetServerId: targetServer.id, targetRepoId: 'target-ws', stash: true,
            });

            expect(r.result).toMatchObject({ success: true, sha: 'def456abc789', targetBranch: 'main', appliedCount: 2 });
            expect(r.source).toMatchObject({ serverId: sourceServer.id, serverLabel: 'Source Server', repoId: 'source-ws' });
            expect(r.source?.commits.map(c => c.sha)).toEqual(['abc123def456', fullB]);
            expect(r.targetServerLabel).toBe('Target Server');
            expect(source.requests).toEqual([
                { method: 'POST', url: '/rpc/coc.v1.GitService/ExportPatch', body: { repoId: 'source-ws', shas: ['abc123def456', fullB] } },
            ]);
            expect(target.requests).toHaveLength(1);
            expect(target.requests[0]).toMatchObject({
                url: '/rpc/coc.v1.GitService/Run',
                body: {
                    repoId: 'target-ws',
                    applyPatch: {
                        patch: exported.patch, stash: true,
                        source: { serverId: sourceServer.id, serverLabel: 'Source Server', repoId: 'source-ws', normalizedRemoteUrl: 'example.test/org/repo' },
                    },
                },
            });
        });

        it('returns a target refusal in the result, and the facade turns it into GitRunError', async () => {
            const { client, sourceServer, targetServer } = await setup({ success: false, dirty: true, message: 'Target has uncommitted changes' });
            const facade = createRemoteServerFacade(client);
            await expect(facade.cherryPickTransfer({
                source: { serverId: sourceServer.id, workspaceId: 'source-ws', commitHash: 'abc123def456' },
                target: { serverId: targetServer.id, workspaceId: 'target-ws' },
            })).rejects.toMatchObject({ name: 'GitRunError', body: { dirty: true, error: 'Target has uncommitted changes' } });
        });

        it('rejects bad input, unknown servers and offline servers', async () => {
            const client = startApi(new DevTunnelConnector());
            const base = { sourceRepoId: 's', targetRepoId: 't', targetServerId: '', sourceServerId: '' };
            await expect(client.transferCommits({ ...base, shas: ['not-a-hash!'] })).rejects.toMatchObject({ code: Code.InvalidArgument });
            await expect(client.transferCommits({ ...base, shas: [] })).rejects.toMatchObject({ code: Code.InvalidArgument });
            await expect(client.transferCommits({ ...base, sourceServerId: 'gone', shas: ['abc1234'] })).rejects.toMatchObject({ code: Code.NotFound });
            // No local base URL in this test: a local endpoint is unavailable.
            await expect(client.transferCommits({ ...base, shas: ['abc1234'] })).rejects.toMatchObject({ code: Code.Unavailable });

            const deadServer = http.createServer(() => {});
            const dead = await start(deadServer);
            await stop(deadServer);
            const offline = (await client.addRemoteServer({ kind: RemoteServerKind.URL, label: 'Down', address: dead.baseUrl })).server!;
            await expect(client.transferCommits({ ...base, sourceServerId: offline.id, shas: ['abc1234'] }))
                .rejects.toMatchObject({ code: Code.Unavailable, rawMessage: expect.stringContaining('"Down" is not online') });
        });

        it('names the server and phase when the remote export fails', async () => {
            const source = await startGitCoc('source-coc', {});
            const target = await startGitCoc('target-coc', { run: { success: true } });
            const client = startApi(new DevTunnelConnector());
            const sourceServer = (await client.addRemoteServer({ kind: RemoteServerKind.URL, label: 'Source Server', address: source.baseUrl })).server!;
            const targetServer = (await client.addRemoteServer({ kind: RemoteServerKind.URL, label: 'Target Server', address: target.baseUrl })).server!;
            await expect(client.transferCommits({
                sourceServerId: sourceServer.id, sourceRepoId: 'source-ws', shas: ['abc1234'], targetServerId: targetServer.id, targetRepoId: 't', stash: false,
            })).rejects.toMatchObject({ code: Code.NotFound, rawMessage: expect.stringContaining(`Cherry-pick export failed on Source Server (${sourceServer.id})`) });
            expect(target.requests).toEqual([]);
        });
    });
});
