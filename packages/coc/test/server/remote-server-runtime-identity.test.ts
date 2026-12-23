import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { checkRemoteServerHealth } from '../../src/server/servers/remote-server-health';
import { RemoteServerRuntimeService } from '../../src/server/servers/remote-server-runtime-service';
import { RemoteServerStore } from '../../src/server/servers/remote-server-store';
import { SqliteProcessStore } from '@plusplusoneplusplus/forge';

vi.mock('../../src/server/servers/remote-server-health', () => ({
    checkRemoteServerHealth: vi.fn(), requestRemoteServerRestart: vi.fn(),
}));

const dataDirs: string[] = [];
afterEach(() => {
    for (const dir of dataDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
    vi.resetAllMocks();
});

function setup(kind: 'ssh' | 'devtunnel' | 'url', onRuntimeObserved?: (serverId: string) => void) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'remote-identity-'));
    dataDirs.push(dir);
    const store = new RemoteServerStore(new SqliteProcessStore({ dbPath: ':memory:' }).getDatabase());
    const server = store.create(kind === 'ssh'
        ? { kind, label: 'Remote', host: 'remote', localPort: 51000 }
        : kind === 'devtunnel' ? { kind, label: 'Remote', tunnelId: 'tunnel' }
        : { kind, label: 'Remote', url: 'http://localhost:51000' });
    const state = { status: 'online', effectiveUrl: 'http://localhost:51000', port: 51000 };
    const connector = { connect: vi.fn(), getState: () => state, disconnect: vi.fn() };
    const service = new RemoteServerRuntimeService({ store, connector: connector as any, sshConnector: connector as any, onRuntimeObserved, listHealthRefreshMs: 0 });
    vi.mocked(checkRemoteServerHealth).mockImplementation(async target => ({
        serverId: target.serverId, kind: target.kind, status: 'online',
        effectiveUrl: target.baseUrl, serverIdentity: 'destination-a', lastChecked: 1,
    }));
    return { service, store, server, state, connector };
}

describe('remote runtime destination identity', () => {
    it.each(['ssh', 'devtunnel'] as const)('refreshes %s identity without connecting idle entries', async kind => {
        const { service, server, state, connector } = setup(kind);
        state.status = 'idle';
        service.list();
        expect(checkRemoteServerHealth).not.toHaveBeenCalled();
        expect(connector.connect).not.toHaveBeenCalled();
        state.status = 'online';
        service.list();
        await vi.waitFor(() => expect(service.runtimeById(server.id)?.serverIdentity).toBe('destination-a'));
        expect(service.decorate(server).serverIdentity).toBe('destination-a');
    });

    it.each(['ssh', 'devtunnel'] as const)('revalidates %s identity at a changed forwarded port', async kind => {
        const { service, server, state } = setup(kind);
        await service.healthById(server.id);
        state.effectiveUrl = 'http://localhost:52000';
        expect(service.runtimeById(server.id)?.serverIdentity).toBeUndefined();
        await service.healthById(server.id);
        expect(service.runtimeById(server.id)).toMatchObject({ serverIdentity: 'destination-a', effectiveUrl: state.effectiveUrl });
        vi.mocked(checkRemoteServerHealth).mockResolvedValueOnce({ serverId: server.id, kind,
            status: 'online', effectiveUrl: state.effectiveUrl, serverIdentity: 'destination-b', lastChecked: 2 });
        await service.healthById(server.id);
        expect(service.runtimeById(server.id)?.serverIdentity).toBe('destination-b');
    });

    it.each(['update', 'remove', 'newer-probe'] as const)('discards delayed identity after %s', async action => {
        const { service, server } = setup('url');
        let finish!: (value: any) => void;
        vi.mocked(checkRemoteServerHealth).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
        const pending = service.healthById(server.id);
        await vi.waitFor(() => expect(finish).toBeTypeOf('function'));
        if (action === 'update') await service.update(server.id, { url: 'http://localhost:52000' });
        else if (action === 'remove') service.remove(server.id);
        else await service.healthById(server.id);
        finish({ serverId: server.id, kind: 'url', status: 'online', effectiveUrl: server.url,
            serverIdentity: 'stale-server', lastChecked: 0 });
        await pending;
        expect(service.runtimeById(server.id)?.serverIdentity).toBe(action === 'remove' ? undefined : 'destination-a');
    });

    it('keeps destination identities separate when registry aliases point to different servers', async () => {
        const { service, store, server } = setup('url');
        const second = store.create({ kind: 'url', label: 'Same label', url: 'http://localhost:52000' });
        vi.mocked(checkRemoteServerHealth).mockImplementation(async target => ({
            serverId: target.serverId, kind: target.kind, status: 'online', effectiveUrl: target.baseUrl,
            serverIdentity: target.serverId === server.id ? 'destination-a' : 'destination-b', lastChecked: 1,
        }));
        await Promise.all([service.healthById(server.id), service.healthById(second.id)]);
        expect(service.runtimeById(server.id)?.serverIdentity).toBe('destination-a');
        expect(service.runtimeById(second.id)?.serverIdentity).toBe('destination-b');
        service.remove(server.id);
        expect(service.runtimeById(second.id)?.serverIdentity).toBe('destination-b');
    });

    it('does not reuse identity when a successful health response omits it', async () => {
        const { service, server } = setup('url');
        await service.healthById(server.id);
        vi.mocked(checkRemoteServerHealth).mockResolvedValueOnce({ serverId: server.id, kind: 'url',
            status: 'online', effectiveUrl: server.url, lastChecked: 2 });
        await service.healthById(server.id);
        expect(service.runtimeById(server.id)?.serverIdentity).toBeUndefined();
    });

    it('does not publish a changed identity from an adopted SSH endpoint', async () => {
        const { service, server, state, connector } = setup('ssh');
        const token = {};
        const observe = vi.fn(() => { state.status = 'connecting'; return false; });
        Object.assign(connector, { adoptedHealthToken: () => token, observeAdoptedHealth: observe });
        vi.mocked(checkRemoteServerHealth).mockResolvedValueOnce({
            serverId: server.id, kind: 'ssh', status: 'online', effectiveUrl: state.effectiveUrl,
            serverIdentity: 'different', lastChecked: 2,
        });
        const health = await service.healthById(server.id);
        expect(observe).toHaveBeenCalledWith(server.id, 'different');
        expect(health).toMatchObject({ status: 'offline', error: expect.stringContaining('saved server identity') });
        expect(service.runtimeById(server.id)?.serverIdentity).toBeUndefined();
    });

    it('does not apply an old health result to a replacement adopted tunnel', async () => {
        const { service, server, connector } = setup('ssh');
        let token = {};
        const observe = vi.fn();
        Object.assign(connector, { adoptedHealthToken: () => token, observeAdoptedHealth: observe });
        let finish!: (value: any) => void;
        vi.mocked(checkRemoteServerHealth).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
        const pending = service.healthById(server.id);
        await vi.waitFor(() => expect(finish).toBeTypeOf('function'));
        token = {};
        finish({ serverId: server.id, kind: 'ssh', status: 'online', serverIdentity: 'stale', lastChecked: 2 });
        expect(await pending).toMatchObject({ status: 'offline' });
        expect(observe).not.toHaveBeenCalled();
    });

    // Regression: `list()` answers before its probe finishes, so a dashboard that
    // loaded on a cold cache saw no identity and never refetched; identity-qualified
    // chat links to that server then stayed "unavailable".
    it.each(['url', 'ssh', 'devtunnel'] as const)('announces a newly observed %s identity once', async kind => {
        const observed = vi.fn();
        const { service, server } = setup(kind, observed);
        expect(service.list()[0].serverIdentity).toBeUndefined();
        await vi.waitFor(() => expect(observed).toHaveBeenCalledWith(server.id));
        expect(service.list()[0].serverIdentity).toBe('destination-a');
        await vi.waitFor(() => expect(checkRemoteServerHealth).toHaveBeenCalledTimes(2));
        await new Promise(resolve => setTimeout(resolve, 0));
        expect(observed).toHaveBeenCalledTimes(1);
    });

    it('announces when a probe changes the observed identity or url status', async () => {
        const observed = vi.fn();
        const { service, server } = setup('url', observed);
        await service.healthById(server.id);
        expect(observed).toHaveBeenCalledTimes(1);
        vi.mocked(checkRemoteServerHealth).mockResolvedValueOnce({ serverId: server.id, kind: 'url',
            status: 'offline', effectiveUrl: server.url, lastChecked: 2, error: 'down' });
        await service.healthById(server.id);
        expect(observed).toHaveBeenCalledTimes(2);
        expect(service.runtimeById(server.id)?.status).toBe('offline');
        // Offline, it is still the server it last answered as.
        expect(service.runtimeById(server.id)?.serverIdentity).toBe('destination-a');
    });

    it('keeps the last identity while a server is down, also after a restart here, until its address changes', async () => {
        const { service, store, server } = setup('url');
        await service.healthById(server.id);
        vi.mocked(checkRemoteServerHealth).mockResolvedValue({ serverId: server.id, kind: 'url',
            status: 'offline', effectiveUrl: server.url, lastChecked: 2, error: 'down' });
        await service.healthById(server.id);
        expect(service.runtimeById(server.id)?.serverIdentity).toBe('destination-a');
        // A restart here: a new runtime over the same saved servers, the server still down.
        const restarted = new RemoteServerRuntimeService({ store, connector: { getState: () => undefined } as any, listHealthRefreshMs: 0 });
        expect(restarted.runtimeById(server.id)?.serverIdentity).toBe('destination-a');
        await restarted.healthById(server.id);
        expect(restarted.list()[0].serverIdentity).toBe('destination-a');
        // A label edit keeps it; a new address forgets it.
        await restarted.update(server.id, { label: 'Renamed' });
        expect(restarted.runtimeById(server.id)?.serverIdentity).toBe('destination-a');
        await restarted.update(server.id, { url: 'http://localhost:52000' });
        expect(restarted.runtimeById(server.id)?.serverIdentity).toBeUndefined();
    });

    it('takes a new identity the server answers with over the saved one', async () => {
        const { service, store, server } = setup('url');
        await service.healthById(server.id);
        vi.mocked(checkRemoteServerHealth).mockResolvedValueOnce({ serverId: server.id, kind: 'url',
            status: 'online', effectiveUrl: server.url, serverIdentity: 'destination-b', lastChecked: 2 });
        await service.healthById(server.id);
        expect(service.runtimeById(server.id)?.serverIdentity).toBe('destination-b');
        expect(store.get(server.id)?.knownIdentity).toBe('destination-b');
    });
});
