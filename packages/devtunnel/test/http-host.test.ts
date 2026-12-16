import * as fs from 'node:fs/promises';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as cli from '../src/cli';
import { startHttpProfileHost, type HttpHostOptions, type HttpProfileHost } from '../src/http-host';
import type { DevTunnelHostManagerDeps, DevTunnelHostState } from '../src/host';
import type { DevTunnelRuntime, DevTunnelRuntimeOptions } from '../src/runtime';
import cocProfile from '../src/profiles/coc.json';

const CREATE = '/rpc/coc.v1.ServerService/CreateDevice';
const RENEW = '/rpc/coc.v1.ServerService/RenewTunnelAccess';
const ACCESS = { url: 'https://sample-4000.usw2.devtunnels.ms', token: 'fixture-tunnel-token', expiresAt: new Date('2030-01-01T00:00:00Z') };
const cleanup: Array<() => Promise<unknown>> = [];
afterEach(async () => {
    vi.unstubAllEnvs();
    while (cleanup.length) { await cleanup.pop()!(); }
    vi.restoreAllMocks();
});
function deferred<T>() {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>(done => { resolve = done; });
    return { promise, resolve };
}
interface Device { id: string; name: string; mode: 'tunnel' | 'ssh'; pairedAt: string; lastSeenAt: string }
function device(id = 'device-1', mode: Device['mode'] = 'tunnel'): Device {
    return { id, name: 'Test device', mode, pairedAt: '2026-01-01T00:00:00Z', lastSeenAt: '2026-01-01T00:00:00Z' };
}
function nativePairings(seed: Device[] = []) {
    const devices = new Map(seed.map(value => [value.id, value]));
    const windows = new Set<string>();
    let sequence = 0;
    return {
        list: vi.fn(() => [...devices.values()]),
        open: vi.fn(() => {
            const secret = `pairing-${++sequence}`;
            windows.add(secret);
            return { secret, expiresAtMs: Date.now() + 180_000 };
        }),
        peek: vi.fn((secret: string) => windows.has(secret) ? 'tunnel' : undefined),
        claim: vi.fn((secret: string, name: string) => {
            if (!windows.delete(secret)) { throw new Error('Invalid pairing'); }
            const value = { ...device(`claimed-${sequence}`), name };
            devices.set(value.id, value);
            return { device: value, deviceSecret: 'fixture-device-secret' };
        }),
        authenticate: vi.fn((id: string, secret: string, mode: string) => {
            const value = devices.get(id);
            if (!value || value.mode !== mode || secret !== 'fixture-device-secret') { throw new Error('Invalid device'); }
            return value;
        }),
        remove: vi.fn((id: string) => devices.delete(id)),
        closeAll: vi.fn(() => windows.clear()),
        sweep: vi.fn(),
    };
}
async function listener(handler: http.RequestListener): Promise<{ server: http.Server; port: number }> {
    const server = http.createServer(handler);
    await new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', resolve);
    });
    cleanup.push(() => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()); }));
    return { server, port: (server.address() as AddressInfo).port };
}
interface Response { status: number; headers: http.IncomingHttpHeaders; text: string }
function request(port: number, target: string, options: { method?: string; headers?: http.OutgoingHttpHeaders; body?: string } = {}): Promise<Response> {
    return new Promise((resolve, reject) => {
        const req = http.request({ host: '127.0.0.1', port, path: target, method: options.method ?? 'GET', headers: options.headers, agent: false }, res => {
            const chunks: Buffer[] = [];
            res.on('data', chunk => chunks.push(Buffer.from(chunk)));
            res.on('error', reject);
            res.on('end', () => resolve({ status: res.statusCode!, headers: res.headers, text: Buffer.concat(chunks).toString('utf8') }));
        });
        req.on('error', reject);
        req.setTimeout(3000, () => req.destroy(new Error('Test request timed out')));
        req.end(options.body);
    });
}
const credential = (id = 'device-1') => ({ 'x-coc-device': `${id} fixture-device-secret` });
const json = (value: unknown) => ({ method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(value) });
async function fixture(seed: Device[] = [], upstreamHandler: http.RequestListener = (_req, res) => res.end('upstream')) {
    const directory = await fs.mkdtemp(path.join(tmpdir(), 'devtunnel-http-host-'));
    cleanup.push(() => fs.rm(directory, { recursive: true, force: true }));
    const profileFile = path.join(directory, 'profile.json');
    await fs.writeFile(profileFile, JSON.stringify({ ...cocProfile, id: 'teapot', preferenceFileName: 'teapot-devtunnel.json', pairing: { capability: 'teapot' } }));
    const upstream = await listener(upstreamHandler);
    const pairings = nativePairings(seed);
    const manager = {
        state: { status: 'off' } as DevTunnelHostState,
        start: vi.fn(async (_settings: { tunnelId: string; port: number }) => {
            manager.state = { status: 'online', publicUrl: ACCESS.url };
            managerDeps?.onStateChange?.(manager.state);
            return manager.state;
        }),
        stop: vi.fn(async () => { manager.state = { status: 'off' }; }),
    };
    let managerDeps: DevTunnelHostManagerDeps | undefined;
    const config = { version: 1, tunnelId: 'fixture-tunnel', enabled: false };
    const runtime = {
        readConfig: vi.fn(() => ({ ...config })),
        defaultConfig: vi.fn(() => ({ ...config })),
        setTunnelId: vi.fn((id: string) => { config.tunnelId = id; return { ...config }; }),
        setEnabled: vi.fn((enabled: boolean) => { config.enabled = enabled; return { ...config }; }),
        setPublicUrl: vi.fn(() => ({ ...config })),
        createPairings: vi.fn(() => pairings),
        createHostManager: vi.fn((deps: DevTunnelHostManagerDeps) => { managerDeps = deps; return manager; }),
        mintTunnelAccess: vi.fn(async () => ({ ...ACCESS })),
    };
    const createRuntime = vi.fn((_options: DevTunnelRuntimeOptions) => runtime as unknown as DevTunnelRuntime);
    const options: HttpHostOptions = { profileFile, stateDir: path.join(directory, 'state'), upstream: `http://127.0.0.1:${upstream.port}`, port: 0, adminPort: 0, tunnelId: 'fixture-tunnel', claimTunnel: true };
    let host: HttpProfileHost;
    async function start(overrides: Partial<HttpHostOptions> = {}) {
        const started = await startHttpProfileHost({ ...options, ...overrides }, { createRuntime });
        host = started;
        cleanup.push(() => started.close());
        return started;
    }
    async function admin(target: string, method = 'GET', extraHeaders: http.OutgoingHttpHeaders = {}) {
        const secret = (await fs.readFile(path.join(options.stateDir, 'admin-token'), 'utf8')).trim();
        return request(host.status().adminPort, target, { method, headers: { 'x-shortcuts-admin': secret, ...extraHeaders } });
    }
    return { directory, options, upstream, pairings, runtime, manager, createRuntime, start, admin };
}

// System-contract boundary: real temporary profile/state files and loopback HTTP,
// with native Pairings, CLI/token minting, and tunnel hosting replaced by fakes.
describe('HTTP profile host system contracts (no live tunnel or native addon)', () => {
    it.each(['empty', 'matching', 'tcp', 'mismatched', 'multiple'] as const)('reconciles dedicated tunnel bindings without tunnel create or port delete (%s)', async scenario => {
        const runner = vi.fn<cli.DevTunnelCliRunner>().mockResolvedValue({ exitCode: 0, stdout: '', stderr: '' });
        vi.spyOn(cli, 'createDevTunnelCliRunner').mockReturnValue(runner);
        vi.spyOn(cli, 'resolveDevTunnelCliPath').mockReturnValue('fixture-devtunnel');
        const f = await fixture();
        const host = await f.start();
        const binding = { tunnelId: f.options.tunnelId, port: host.status().port };
        const matching = { portNumber: binding.port, protocol: 'http' };
        const metadata = {
            empty: { warning: 'No ports found.' },
            matching: { ports: [matching] },
            tcp: { ports: [{ ...matching, protocol: 'tcp' }] },
            mismatched: { ports: [{ ...matching, portNumber: binding.port + 1 }] },
            multiple: { ports: [matching, { ...matching, portNumber: binding.port + 1 }] },
        }[scenario];
        runner.mockResolvedValueOnce({ exitCode: 0, stdout: JSON.stringify(metadata), stderr: '' });
        const [deps] = f.runtime.createHostManager.mock.calls[0];
        const result = await deps.ensureBinding!(binding);
        if (scenario === 'empty' || scenario === 'matching') {
            expect(result).toEqual({ ok: true, port: binding.port });
        } else {
            expect(result).toMatchObject({ ok: false, category: 'multiple-http-ports' });
        }
        expect(runner.mock.calls).toEqual([
            ['fixture-devtunnel', ['port', 'list', binding.tunnelId, '--json']],
            ...(scenario === 'empty' ? [['fixture-devtunnel', ['port', 'create', binding.tunnelId, '-p', String(binding.port), '--protocol', 'http']]] : []),
        ]);
    });

    it('requires explicit tunnel ownership and validates profile/upstream before factories or state writes', async () => {
        const f = await fixture();
        for (const overrides of [
            { claimTunnel: false },
            { upstream: 'http://example.test:4000' },
            { upstream: 'http://0.0.0.0:4000' },
            { upstream: 'http://localhost:4000' },
            { upstream: 'https://127.0.0.1:4000' },
            { upstream: 'http://127.0.0.1:4000/base' },
        ]) {
            await expect(startHttpProfileHost({ ...f.options, ...overrides }, { createRuntime: f.createRuntime })).rejects.toThrow();
        }
        await fs.writeFile(f.options.profileFile, '{"version":1,"pairing":{"capability":"teapot"}}');
        await expect(f.start()).rejects.toThrow('Unable to load Dev Tunnel profile');
        expect(f.createRuntime).not.toHaveBeenCalled();
        await expect(fs.stat(f.options.stateDir)).rejects.toMatchObject({ code: 'ENOENT' });
    });

    it('binds distinct public/admin listeners, uses the selected profile, and protects local administration', async () => {
        const f = await fixture([device()]);
        const host = await f.start();
        const status = host.status();
        expect(status.port).toBeGreaterThan(0);
        expect(status.adminPort).not.toBe(status.port);
        expect(status).toMatchObject({ tunnelId: f.options.tunnelId, tunnelStatus: 'online', upstream: f.options.upstream });
        const [runtimeOptions] = f.createRuntime.mock.calls[0];
        expect(runtimeOptions.profile).toMatchObject({ id: 'teapot', pairing: { capability: 'teapot' } });
        expect(runtimeOptions.getPort()).toBe(status.port);
        expect(f.manager.start).toHaveBeenCalledWith({ tunnelId: f.options.tunnelId, port: status.port });
        expect(f.runtime.createPairings).toHaveBeenCalledWith(expect.objectContaining({ authorizedKeysPath: path.join(f.options.stateDir, 'authorized_keys'), hostKeyDir: path.join(f.options.stateDir, 'ssh') }));
        expect((await request(status.adminPort, '/shortcuts/status')).status).toBe(401);
        expect((await request(status.adminPort, '/shortcuts/status', { headers: credential() })).status).toBe(401);
        expect((await f.admin('/shortcuts/status', 'GET', { origin: 'https://example.test' })).status).toBe(401);
        expect((await f.admin('/shortcuts/status', 'GET', { cookie: 'session=fixture' })).status).toBe(401);
        expect(JSON.parse((await f.admin('/shortcuts/status')).text)).toEqual(status);
        const secret = (await fs.readFile(path.join(f.options.stateDir, 'admin-token'), 'utf8')).trim();
        expect((await request(status.port, '/shortcuts/pair', { method: 'POST', headers: { 'x-shortcuts-admin': secret } })).status).not.toBe(200);
        expect((await request(status.port, '/shortcuts/status', { headers: { ...credential(), 'x-shortcuts-admin': secret } })).status).toBe(403);
        expect(f.pairings.open).not.toHaveBeenCalled();
        expect(f.runtime.mintTunnelAccess).not.toHaveBeenCalled();
    });

    it('rejects anonymous and browser-context application access without contacting the upstream', async () => {
        const upstream = vi.fn((_req: http.IncomingMessage, res: http.ServerResponse) => res.end('unexpected'));
        const f = await fixture([device()], upstream);
        const host = await f.start();
        expect((await request(host.status().port, '/api/sessions')).status).toBe(401);
        expect((await request(host.status().port, '/api/sessions', { headers: { 'x-coc-device': 'device-1 wrong-secret' } })).status).toBe(401);
        expect((await request(host.status().port, '/api/sessions', { headers: { ...credential(), origin: 'https://example.test' } })).status).toBe(403);
        expect((await request(host.status().port, '/api/sessions', { headers: { ...credential(), cookie: 'session=fixture' } })).status).toBe(403);
        expect(upstream).not.toHaveBeenCalled();
    });

    it('opens native tunnel pairing, claims once after minting, and lists only safe device metadata', async () => {
        const f = await fixture();
        const host = await f.start();
        const pairing = await f.admin('/shortcuts/pair', 'POST');
        expect(pairing.status).toBe(200);
        const { qrText } = JSON.parse(pairing.text);
        expect(qrText).toMatch(/^coc-pair:/);
        const payload = JSON.parse(Buffer.from(qrText.slice('coc-pair:'.length), 'base64url').toString('utf8'));
        expect(payload).toMatchObject({ version: 1, serverName: 'Teapot', pairingSecret: 'pairing-1', tunnel: { url: ACCESS.url, token: ACCESS.token } });
        expect(f.pairings.open).toHaveBeenCalledWith('tunnel', host.status().port);
        const input = json({ pairingSecret: payload.pairingSecret, name: 'Phone' });
        const claimed = await request(host.status().port, CREATE, input);
        expect(claimed.status).toBe(200);
        expect(JSON.parse(claimed.text)).toMatchObject({ device: { id: 'claimed-1', name: 'Phone', mode: 'PAIRING_MODE_DEV_TUNNEL' }, deviceSecret: 'fixture-device-secret', tunnelToken: ACCESS.token, tunnelTokenExpiresAt: ACCESS.expiresAt.toISOString() });
        expect(f.pairings.claim).toHaveBeenCalledWith(payload.pairingSecret, 'Phone', undefined, host.status().port);
        expect(f.pairings.claim.mock.invocationCallOrder[0]).toBeGreaterThan(f.runtime.mintTunnelAccess.mock.invocationCallOrder[1]);
        expect((await request(host.status().port, CREATE, input)).status).toBe(403);
        expect(f.pairings.claim).toHaveBeenCalledTimes(1);
        expect((await request(host.status().port, '/api/anything', { headers: credential('claimed-1') })).status).toBe(200);
        const listed = JSON.parse((await f.admin('/shortcuts/devices')).text);
        expect(listed).toEqual({ devices: [{ id: 'claimed-1', name: 'Phone', pairedAt: device().pairedAt, lastSeenAt: device().lastSeenAt }] });
        expect(JSON.stringify(listed)).not.toContain('secret');
    });

    it('does not let an incomplete anonymous enrollment upload block local pairing', async () => {
        const f = await fixture();
        const host = await f.start();
        const continued = deferred<void>(), completed = deferred<number>();
        const partialBody = '{"pairingSecret":"invalid","name":"Slow upload"';
        const upload = http.request({
            host: '127.0.0.1', port: host.status().port, path: CREATE, method: 'POST', agent: false,
            headers: { 'content-type': 'application/json', expect: '100-continue', 'content-length': Buffer.byteLength(partialBody) + 1 },
        }, res => {
            res.resume();
            res.on('end', () => completed.resolve(res.statusCode!));
        });
        upload.on('error', () => undefined);
        upload.once('continue', () => continued.resolve());
        cleanup.push(async () => { upload.destroy(); });
        upload.flushHeaders();
        await continued.promise;
        await new Promise<void>(resolve => { upload.write(partialBody, () => resolve()); });
        expect(f.runtime.mintTunnelAccess).not.toHaveBeenCalled();
        const paired = await f.admin('/shortcuts/pair', 'POST');
        expect(paired.status).toBe(200);
        expect(f.runtime.mintTunnelAccess).toHaveBeenCalledTimes(1);
        expect(f.pairings.open).toHaveBeenCalledTimes(1);
        upload.end('}');
        expect(await completed.promise).toBe(403);
        expect(f.runtime.mintTunnelAccess).toHaveBeenCalledTimes(1);
    });

    it('rechecks native pairing validity after an asynchronous mint before releasing credentials', async () => {
        const f = await fixture();
        const host = await f.start();
        const pairing = JSON.parse((await f.admin('/shortcuts/pair', 'POST')).text);
        const payload = JSON.parse(Buffer.from(pairing.qrText.slice('coc-pair:'.length), 'base64url').toString('utf8'));
        const entered = deferred<void>(), mint = deferred<typeof ACCESS>();
        f.runtime.mintTunnelAccess.mockImplementationOnce(() => { entered.resolve(); return mint.promise; });
        const pending = request(host.status().port, CREATE, json({ pairingSecret: payload.pairingSecret, name: 'Phone' }));
        await entered.promise;
        f.pairings.closeAll();
        mint.resolve(ACCESS);
        const response = await pending;
        expect(response.status).toBe(403);
        expect(response.text).not.toContain(ACCESS.token);
        expect(f.pairings.claim).toHaveBeenCalledTimes(1);
        expect(f.pairings.list()).toEqual([]);
    });

    it('binds renewal to matching header/body device credentials and refuses offline minting', async () => {
        const f = await fixture([device()]);
        const host = await f.start();
        const renew = (id = 'device-1', secret = 'fixture-device-secret') => ({ ...json({ deviceId: id, deviceSecret: secret }), headers: { ...json({}).headers, ...credential() } });
        expect((await request(host.status().port, RENEW, renew('other-device'))).status).toBe(403);
        expect((await request(host.status().port, RENEW, renew('device-1', 'wrong'))).status).toBe(403);
        expect(f.runtime.mintTunnelAccess).not.toHaveBeenCalled();
        const response = await request(host.status().port, RENEW, renew());
        expect(response.status).toBe(200);
        expect(JSON.parse(response.text)).toEqual({ url: ACCESS.url, token: ACCESS.token, expiresAt: ACCESS.expiresAt.toISOString() });
        expect(f.pairings.authenticate).toHaveBeenCalledWith('device-1', 'fixture-device-secret', 'tunnel');
        f.manager.state = { status: 'off' };
        expect((await request(host.status().port, RENEW, renew())).status).toBe(403);
        expect(f.runtime.mintTunnelAccess).toHaveBeenCalledTimes(1);
    });

    it('does not release renewed tunnel access when the device is revoked while minting', async () => {
        const f = await fixture([device()]);
        const host = await f.start();
        const entered = deferred<void>(), mint = deferred<typeof ACCESS>();
        f.runtime.mintTunnelAccess.mockImplementationOnce(() => { entered.resolve(); return mint.promise; });
        const pending = request(host.status().port, RENEW, { ...json({ deviceId: 'device-1', deviceSecret: 'fixture-device-secret' }), headers: { 'content-type': 'application/json', ...credential() } });
        await entered.promise;
        expect((await f.admin('/shortcuts/devices/device-1', 'DELETE')).status).toBe(200);
        mint.resolve(ACCESS);
        const response = await pending;
        expect(response.status).toBe(403);
        expect(response.text).not.toContain(ACCESS.token);
        expect((await request(host.status().port, '/api/sessions', { headers: credential() })).status).toBe(401);
        expect(f.pairings.remove).toHaveBeenCalledWith('device-1');
    });

    it('forwards the full application method/path/query/body with caller Teapot auth, never ambient auth', async () => {
        const seen: Array<{ method: string; url: string; headers: http.IncomingHttpHeaders; body: string }> = [];
        const f = await fixture([device()], async (req, res) => {
            const chunks: Buffer[] = [];
            for await (const chunk of req) { chunks.push(Buffer.from(chunk)); }
            seen.push({ method: req.method!, url: req.url!, headers: req.headers, body: Buffer.concat(chunks).toString('utf8') });
            res.writeHead(201, { 'content-type': 'application/json' });
            res.end('{"accepted":true}');
        });
        vi.stubEnv('TEAPOT_TOKEN', 'ambient-token-must-not-leak');
        const host = await f.start();
        const target = '/api/new-application-operation?name=a%2Bb&repeat=1&repeat=2';
        const response = await request(host.status().port, target, { method: 'POST', headers: { ...credential(), 'content-type': 'application/json', 'x-teapot-token': 'caller-token', authorization: 'Bearer tunnel-transport' }, body: '{"operation":"fixture"}' });
        expect(response.status).toBe(201);
        expect(response.text).toBe('{"accepted":true}');
        expect(seen[0]).toMatchObject({ method: 'POST', url: target, body: '{"operation":"fixture"}', headers: { 'x-teapot-token': 'caller-token' } });
        expect(seen[0].headers['x-coc-device']).toBeUndefined();
        expect(seen[0].headers.authorization).toBeUndefined();
        expect((await request(host.status().port, '/unlisted-route', { method: 'DELETE', headers: credential() })).status).toBe(201);
        expect(seen[1]).toMatchObject({ method: 'DELETE', url: '/unlisted-route', body: '' });
        expect(seen[1].headers['x-teapot-token']).toBeUndefined();
        const rpcTarget = '/rpc/coc.v1.ServerService/ApplicationOperation';
        expect((await request(host.status().port, rpcTarget, { method: 'PATCH', headers: credential(), body: 'opaque application body' })).status).toBe(201);
        expect(seen[2]).toMatchObject({ method: 'PATCH', url: rpcTarget, body: 'opaque application body' });
        expect(JSON.stringify(seen)).not.toContain('ambient-token-must-not-leak');
    });

    it('loads persistent tunnel devices but never promotes SSH devices to HTTP credentials', async () => {
        const f = await fixture([device(), device('ssh-device', 'ssh')]);
        let host = await f.start();
        expect((await request(host.status().port, '/api/sessions', { headers: credential() })).status).toBe(200);
        expect((await request(host.status().port, '/api/sessions', { headers: credential('ssh-device') })).status).toBe(401);
        expect(JSON.parse((await f.admin('/shortcuts/devices')).text).devices.map((d: Device) => d.id)).toEqual(['device-1']);
        await f.admin('/shortcuts/devices/device-1', 'DELETE');
        await host.close();
        host = await f.start();
        expect((await request(host.status().port, '/api/sessions', { headers: credential() })).status).toBe(401);
        expect(JSON.parse((await f.admin('/shortcuts/devices')).text)).toEqual({ devices: [] });
    });

    it('aborts an active upstream stream on revocation and denies future requests', async () => {
        const upstreamClosed = deferred<void>();
        const f = await fixture([device()], (_req, res) => {
            res.on('close', () => upstreamClosed.resolve());
            res.writeHead(200, { 'content-type': 'text/event-stream' });
            res.write('data: fixture\n\n');
        });
        const host = await f.start();
        const streamClosed = deferred<void>();
        const stream = await new Promise<http.IncomingMessage>((resolve, reject) => {
            const req = http.get({ host: '127.0.0.1', port: host.status().port, path: '/api/events', headers: credential(), agent: false }, res => {
                res.on('error', () => undefined);
                res.on('close', () => streamClosed.resolve());
                res.once('data', () => resolve(res));
            });
            req.on('error', reject);
        });
        cleanup.push(async () => { stream.destroy(); });
        expect((await f.admin('/shortcuts/devices/device-1', 'DELETE')).status).toBe(200);
        await Promise.all([upstreamClosed.promise, streamClosed.promise]);
        expect((await request(host.status().port, '/api/events', { headers: credential() })).status).toBe(401);
    });

    it('releases listeners and the startup lock after host-manager failure so startup can retry', async () => {
        const f = await fixture();
        f.manager.start.mockRejectedValueOnce(new Error('Fixture host start failure'));
        await expect(f.start()).rejects.toThrow('Fixture host start failure');
        expect(f.manager.stop).toHaveBeenCalledTimes(1);
        expect(f.pairings.closeAll).toHaveBeenCalledTimes(1);
        expect(f.runtime.setEnabled).not.toHaveBeenCalled();
        await expect(fs.stat(path.join(f.options.stateDir, 'http-host.lock'))).rejects.toMatchObject({ code: 'ENOENT' });
        const host = await f.start();
        expect(host.status().tunnelStatus).toBe('online');
        await host.close();
        await host.close();
        expect(f.manager.stop).toHaveBeenCalledTimes(2);
    });

    it('cleans up when host startup resolves to a failed state rather than rejecting', async () => {
        const f = await fixture();
        f.manager.start.mockImplementationOnce(async () => {
            f.manager.state = { status: 'failed', error: { category: 'cli-missing', message: 'Fixture CLI missing' } };
            return f.manager.state;
        });
        await expect(f.start()).rejects.toThrow('Shortcuts HTTP host could not start');
        expect(f.manager.stop).toHaveBeenCalledTimes(1);
        expect(f.pairings.closeAll).toHaveBeenCalledTimes(1);
        expect(f.runtime.setEnabled).not.toHaveBeenCalled();
        await expect(fs.stat(path.join(f.options.stateDir, 'host-status.json'))).rejects.toMatchObject({ code: 'ENOENT' });
        await expect(fs.stat(path.join(f.options.stateDir, 'http-host.lock'))).rejects.toMatchObject({ code: 'ENOENT' });
        expect((await f.start()).status().tunnelStatus).toBe('online');
    });

    it('binds persisted authorization to one upstream instance and tunnel before loading devices', async () => {
        const f = await fixture([device()]);
        const host = await f.start();
        await host.close();
        f.createRuntime.mockClear();
        f.runtime.createPairings.mockClear();
        for (const overrides of [{ upstream: 'http://127.0.0.1:1' }, { tunnelId: 'another-tunnel' }]) {
            await expect(f.start(overrides)).rejects.toThrow('another instance or tunnel');
        }
        expect(f.createRuntime).not.toHaveBeenCalled();
        expect(f.runtime.createPairings).not.toHaveBeenCalled();
        await expect(fs.stat(path.join(f.options.stateDir, 'http-host.lock'))).rejects.toMatchObject({ code: 'ENOENT' });
        expect((await f.start()).status().tunnelStatus).toBe('online');
    });

    it('acknowledges local stop and closes both listeners and the tunnel manager', async () => {
        const f = await fixture();
        const host = await f.start();
        const status = host.status();
        const response = await f.admin('/shortcuts/stop', 'POST');
        expect(response.status).toBe(200);
        expect(JSON.parse(response.text)).toEqual({ stopped: true });
        await vi.waitFor(() => expect(f.manager.stop).toHaveBeenCalledTimes(1));
        await vi.waitFor(async () => {
            await expect(fs.stat(path.join(f.options.stateDir, 'http-host.lock'))).rejects.toMatchObject({ code: 'ENOENT' });
        });
        await expect(request(status.port, '/api/sessions')).rejects.toMatchObject({ code: 'ECONNREFUSED' });
        await expect(request(status.adminPort, '/shortcuts/status')).rejects.toMatchObject({ code: 'ECONNREFUSED' });
    });

    it('cleans up a partially bound host when the admin port is occupied and rejects duplicate ownership', async () => {
        const f = await fixture();
        const occupied = await listener((_req, res) => res.end());
        await expect(f.start({ adminPort: occupied.port })).rejects.toMatchObject({ code: 'EADDRINUSE' });
        expect(f.runtime.createHostManager).not.toHaveBeenCalled();
        await expect(fs.stat(path.join(f.options.stateDir, 'http-host.lock'))).rejects.toMatchObject({ code: 'ENOENT' });
        const host = await f.start();
        const secondFactory = vi.fn(() => f.runtime as unknown as DevTunnelRuntime);
        await expect(startHttpProfileHost(f.options, { createRuntime: secondFactory })).rejects.toMatchObject({ code: 'EEXIST' });
        expect(secondFactory).not.toHaveBeenCalled();
        expect((await f.admin('/shortcuts/status')).status).toBe(200);
        await host.close();
    });
});
