import { EventEmitter } from 'events';
import * as fs from 'fs';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DevTunnelConnector, type DevTunnelChildProcess } from '../../src/server/servers/devtunnel-connector';
import { RemoteServerActionError, RemoteServerRuntimeService } from '../../src/server/servers/remote-server-runtime-service';
import { RemoteServerStore } from '../../src/server/servers/remote-server-store';
import { SqliteProcessStore } from '@plusplusoneplusplus/forge';
import { SshConnector } from '../../src/server/servers/ssh-connector';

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

async function eventually(assertion: () => void): Promise<void> {
    let lastError: unknown;
    for (let i = 0; i < 40; i += 1) {
        try {
            assertion();
            return;
        } catch (error) {
            lastError = error;
            await new Promise(resolve => setTimeout(resolve, 25));
        }
    }
    throw lastError;
}

async function startRemoteCoc(serverIdentity?: unknown): Promise<StartedServer> {
    const server = http.createServer((req, res) => {
        if (req.url === '/rpc/coc.v1.ServerService/GetServer') {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ server: {
                name: 'remote-box', version: '1.2.3', commit: 'abc123', chatCount: '3',
                startedAt: new Date(Date.now() - 12_000).toISOString(),
                ...(typeof serverIdentity === 'string' ? { identity: serverIdentity } : {}),
            } }));
            return;
        }
        res.writeHead(404);
        res.end();
    });
    return start(server);
}

describe('RemoteServerRuntimeService', () => {
    let dataDir: string;
    let remoteServer: http.Server | undefined;

    beforeEach(() => {
        dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'remote-server-runtime-service-'));
    });

    afterEach(async () => {
        if (remoteServer?.listening) await stop(remoteServer);
        fs.rmSync(dataDir, { recursive: true, force: true });
        vi.useRealTimers();
        vi.restoreAllMocks();
    });

    function createService(options?: { sshConnector?: SshConnector; connector?: DevTunnelConnector }): {
        store: RemoteServerStore;
        service: RemoteServerRuntimeService;
        connector: DevTunnelConnector;
    } {
        const store = new RemoteServerStore(new SqliteProcessStore({ dbPath: ':memory:' }).getDatabase());
        const connector = options?.connector ?? new DevTunnelConnector();
        const service = new RemoteServerRuntimeService({
            store,
            connector,
            sshConnector: options?.sshConnector,
        });
        return { store, service, connector };
    }

    it.each(['stable-server-uuid', undefined, '', '   ', 42])('reads optional destination identity %j from health', async identity => {
        const remote = await startRemoteCoc(identity);
        remoteServer = remote.server;
        const { service } = createService();
        const server = await service.create({ kind: 'url', label: 'Remote', url: remote.baseUrl });
        const expected = identity === 'stable-server-uuid' ? identity : undefined;
        expect(server.serverIdentity).toBe(expected);
        expect((await service.healthById(server.id))?.serverIdentity).toBe(expected);
        expect(service.runtimeById(server.id)?.serverIdentity).toBe(expected);
        expect(server.id).not.toBe(identity);
    });

    it('serves stale direct-URL runtime state and refreshes reachability in the background', async () => {
        const remote = await startRemoteCoc();
        remoteServer = remote.server;
        const { store, service } = createService();
        const server = store.create({ kind: 'url', label: 'Remote', url: remote.baseUrl });

        expect(service.list()[0]).toMatchObject({
            id: server.id,
            kind: 'url',
            status: 'idle',
            effectiveUrl: remote.baseUrl,
        });

        await eventually(() => {
            expect(service.runtimeById(server.id)).toMatchObject({
                kind: 'url',
                status: 'online',
                effectiveUrl: remote.baseUrl,
            });
        });
        expect(service.list()[0]).toMatchObject({
            kind: 'url',
            status: 'online',
            effectiveUrl: remote.baseUrl,
        });
    });

    it('starts at most one background health probe per server per refresh window, however often it is listed', async () => {
        let probes = 0;
        const remote = await start(http.createServer((req, res) => {
            probes += 1;
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ server: { name: 'remote-box', version: '1.2.3', startedAt: new Date().toISOString() } }));
        }));
        remoteServer = remote.server;
        const { store, service } = createService();
        const server = store.create({ kind: 'url', label: 'Remote', url: remote.baseUrl });

        service.list();
        await eventually(() => expect(service.runtimeById(server.id)?.status).toBe('online'));
        for (let i = 0; i < 20; i += 1) service.list();
        await new Promise(resolve => setTimeout(resolve, 100));
        expect(probes).toBe(1);
    });

    it('probes again on list once the refresh window has passed', async () => {
        let probes = 0;
        const remote = await start(http.createServer((req, res) => {
            probes += 1;
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ server: { name: 'remote-box', version: '1.2.3', startedAt: new Date().toISOString() } }));
        }));
        remoteServer = remote.server;
        const store = new RemoteServerStore(new SqliteProcessStore({ dbPath: ':memory:' }).getDatabase());
        const service = new RemoteServerRuntimeService({ store, connector: new DevTunnelConnector(), listHealthRefreshMs: 0 });
        store.create({ kind: 'url', label: 'Remote', url: remote.baseUrl });

        service.list();
        await eventually(() => expect(probes).toBe(1));
        await new Promise(resolve => setTimeout(resolve, 20));
        service.list();
        await eventually(() => expect(probes).toBe(2));
    });

    it('disconnects a DevTunnel only after the last server using that tunnel is removed', () => {
        const { store, service, connector } = createService();
        const disconnectSpy = vi.spyOn(connector, 'disconnect');
        const first = store.create({ kind: 'devtunnel', label: 'First', tunnelId: 'shared-tunnel' });
        const second = store.create({ kind: 'devtunnel', label: 'Second', tunnelId: 'shared-tunnel' });

        expect(service.remove(first.id)).toBe(true);
        expect(disconnectSpy).not.toHaveBeenCalled();

        expect(service.remove(second.id)).toBe(true);
        expect(disconnectSpy).toHaveBeenCalledWith('shared-tunnel');
    });

    it.each(['remove', 'replace'])('stops renewal after the final alias is %s, including an in-flight renewal', async action => {
        vi.useFakeTimers();
        const sixHours = 6 * 60 * 60 * 1000;
        const children: FakeChild[] = [];
        const commandRunner = vi.fn(async () => ({ stdout: '4000 http coc', stderr: '' }));
        const connector = new DevTunnelConnector({
            commandRunner,
            processStarter: () => {
                const child = new FakeChild();
                children.push(child);
                return child;
            },
            healthChecker: async () => true,
        });
        const { store, service } = createService({ connector });
        try {
            const first = store.create({ kind: 'devtunnel', label: 'Workspace A', tunnelId: 'shared-tunnel' });
            const second = store.create({ kind: 'devtunnel', label: 'Workspace B', tunnelId: 'shared-tunnel' });
            await Promise.all([service.connect(first.id), service.connect(second.id)]);
            service.remove(first.id);
            await vi.advanceTimersByTimeAsync(sixHours);
            expect(commandRunner).toHaveBeenCalledTimes(2);
            expect(service.runtimeById(second.id)).toMatchObject({ status: 'online', effectiveUrl: 'http://127.0.0.1:4000' });
            let finish!: (value: { stdout: string; stderr: string }) => void;
            commandRunner.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
            await vi.advanceTimersByTimeAsync(sixHours);
            if (action === 'remove') service.remove(second.id);
            else await service.update(second.id, { tunnelId: 'replacement-tunnel' });
            const spawnCount = children.length;
            finish({ stdout: '5000 http coc', stderr: '' });
            await vi.advanceTimersByTimeAsync(sixHours - 1);
            expect(connector.getState('shared-tunnel').status).toBe('idle');
            expect(children).toHaveLength(spawnCount);
            expect(commandRunner).toHaveBeenCalledTimes(action === 'remove' ? 3 : 4);
        } finally {
            connector.dispose();
        }
    });

    it('reconnects a DevTunnel whose live child stops reaching the remote', async () => {
        const children: FakeChild[] = [];
        const commandRunner = vi.fn(async () => ({ stdout: '4000 http coc', stderr: '' }));
        const connector = new DevTunnelConnector({
            commandRunner,
            processStarter: () => {
                const child = new FakeChild();
                children.push(child);
                return child;
            },
            healthChecker: async () => true,
        });
        const { store, service } = createService({ connector });
        const healthResponses: boolean[] = [];
        vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
            const ok = healthResponses.length ? healthResponses.shift()! : true;
            if (!ok) {
                throw new Error('connect ECONNREFUSED');
            }
            const body = { server: { version: '1.2.3' } };
            return new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });
        });
        try {
            const server = store.create({ kind: 'devtunnel', label: 'Remote', tunnelId: 'stale-tunnel' });
            await service.connect(server.id);
            expect(children).toHaveLength(1);

            // One failed probe is tolerated: the tunnel may just be busy.
            healthResponses.push(false);
            expect((await service.healthById(server.id))?.status).toBe('offline');
            expect(children).toHaveLength(1);
            expect(children[0].killed).toBe(false);

            // The second failure in a row replaces the stale `devtunnel connect` child.
            healthResponses.push(false);
            expect((await service.healthById(server.id))?.status).toBe('offline');
            await eventually(() => expect(children).toHaveLength(2));
            expect(children[0].killed).toBe(true);
            await eventually(() => expect(connector.getState('stale-tunnel').status).toBe('online'));
            expect((await service.healthById(server.id))?.status).toBe('online');
        } finally {
            connector.dispose();
        }
    });

    it('does not reconnect a healthy DevTunnel or one that is not connected', async () => {
        const children: FakeChild[] = [];
        const connector = new DevTunnelConnector({
            commandRunner: async () => ({ stdout: '4000 http coc', stderr: '' }),
            processStarter: () => {
                const child = new FakeChild();
                children.push(child);
                return child;
            },
            healthChecker: async () => true,
        });
        const reconnect = vi.spyOn(connector, 'reconnect');
        const { store, service } = createService({ connector });
        const healthResponses: boolean[] = [];
        vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
            const ok = healthResponses.length ? healthResponses.shift()! : true;
            if (!ok) {
                throw new Error('connect ECONNREFUSED');
            }
            const body = { server: { version: '1.2.3' } };
            return new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });
        });
        try {
            const server = store.create({ kind: 'devtunnel', label: 'Remote', tunnelId: 'healthy-tunnel' });
            await service.connect(server.id);
            // fail, ok, fail: never two misses in a row.
            healthResponses.push(false);
            await service.healthById(server.id);
            await service.healthById(server.id);
            healthResponses.push(false);
            await service.healthById(server.id);
            expect(reconnect).not.toHaveBeenCalled();
            expect(children).toHaveLength(1);
        } finally {
            connector.dispose();
        }
    });

    it('disconnects stale SSH runtime before reconnecting when host settings change', async () => {
        const children: FakeChild[] = [];
        const sshConnector = new SshConnector({
            requireForwardConfirmation: false,
            processStarter: () => {
                const child = new FakeChild();
                children.push(child);
                return child;
            },
            healthChecker: async () => true,
            readinessPollMs: 1,
            initialReconnectBackoffMs: 100_000,
        });
        const disconnectSpy = vi.spyOn(sshConnector, 'disconnect');
        const { store, service } = createService({ sshConnector });
        const server = store.create({ kind: 'ssh', label: 'Box', host: 'ubuntu-arm', localPort: 4000 });

        await service.connect(server.id);
        const updated = await service.update(server.id, { localPort: 5000 });

        expect(disconnectSpy).toHaveBeenCalledWith(server.id);
        expect(children[0].killed).toBe(true);
        expect(updated).toMatchObject({
            kind: 'ssh',
            localPort: 5000,
            status: 'online',
            effectiveUrl: 'http://127.0.0.1:5000',
        });
    });

    it('ends the ssh of an SSH check, so the server added next can forward its port', async () => {
        const children: FakeChild[] = [];
        const sshConnector = new SshConnector({
            requireForwardConfirmation: false,
            processStarter: () => {
                const child = new FakeChild();
                children.push(child);
                return child;
            },
            healthChecker: async () => true,
            readinessPollMs: 1,
            initialReconnectBackoffMs: 100_000,
        });
        const { store, service } = createService({ sshConnector });

        await service.test({ kind: 'ssh', label: 'Box', host: 'ubuntu-arm', localPort: 4000 });

        expect(children).toHaveLength(1);
        expect(children[0].killed).toBe(true);
        expect(store.list()).toEqual([]);
    });

    it('fails restart with a typed 502 when a managed server has no effective endpoint', async () => {
        const { store, service } = createService();
        const server = store.create({ kind: 'devtunnel', label: 'VM', tunnelId: 'missing-endpoint' });

        await expect(service.restart(server.id)).rejects.toMatchObject({
            statusCode: 502,
            message: 'Remote server "VM" has no reachable endpoint to restart',
        } satisfies Partial<RemoteServerActionError>);
    });
});
