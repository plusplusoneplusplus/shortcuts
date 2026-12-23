import * as crypto from 'crypto';
import * as fs from 'fs';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';
import type { AddressInfo } from 'net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Code } from '@connectrpc/connect';
import { PairingMode, ServerService, createCocClient, createCocTransport, decodePairingQr } from '@plusplusoneplusplus/coc-api';
import { createRpcHandler } from '../../src/server/rpc/rpc-handler';
import { PairingError, type Pairings } from '@plusplusoneplusplus/coc-native';
import { COC_DEVTUNNEL_PROFILE, type DevTunnelPairingAdapter, type DevTunnelProfile } from '@plusplusoneplusplus/coc-native/devtunnel';
import { cliTunnelAccess, createDeviceMethods } from '../../src/server/rpc/device-service';

/** The context of a call from the desktop, not from a phone. */
const desktop = { requestHeader: new Headers() } as never;

function hostKeyLine(): string {
    const jwk = crypto.generateKeyPairSync('ed25519').publicKey.export({ format: 'jwk' }) as { x: string };
    const str = (b: Buffer) => { const l = Buffer.alloc(4); l.writeUInt32BE(b.length); return Buffer.concat([l, b]); };
    return `ssh-ed25519 ${Buffer.concat([str(Buffer.from('ssh-ed25519')), str(Buffer.from(jwk.x, 'base64url'))]).toString('base64')}`;
}

function phoneKey(): string {
    const { publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
    const jwk = publicKey.export({ format: 'jwk' }) as { x: string; y: string };
    const q = Buffer.concat([Buffer.from([4]), Buffer.from(jwk.x, 'base64url'), Buffer.from(jwk.y, 'base64url')]);
    const str = (b: Buffer) => { const l = Buffer.alloc(4); l.writeUInt32BE(b.length); return Buffer.concat([l, b]); };
    return `ecdsa-sha2-nistp256 ${Buffer.concat([str(Buffer.from('ecdsa-sha2-nistp256')), str(Buffer.from('nistp256')), str(q)]).toString('base64')} phone`;
}

describe.each([undefined, COC_DEVTUNNEL_PROFILE])('Connect RPC: ServerService devices (profile %j)', profile => {
    let tmp: string;
    let server: http.Server;
    let baseUrl: string;
    let minted: number;
    let authorizedKeys: string;
    let windowMs: number | undefined;
    let disposeDevices: () => void;

    beforeEach(async () => {
        tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-rpc-devices-'));
        authorizedKeys = path.join(tmp, 'home', '.ssh', 'authorized_keys');
        const hostKeys = path.join(tmp, 'etc-ssh');
        fs.mkdirSync(hostKeys);
        fs.writeFileSync(path.join(hostKeys, 'ssh_host_ed25519_key.pub'), `${hostKeyLine()} root@host\n`);
        minted = 0;
        const created = createDeviceMethods({
            profile, dataDir: path.join(tmp, 'data'), getPort: () => 4000, getServer: () => ({ name: 'box', identity: 'id-1' }),
            authorizedKeysPath: authorizedKeys, hostKeyDir: hostKeys, pairingWindowMs: windowMs,
            mintTunnelAccess: async () => ({ url: 'https://abc-4000.usw2.devtunnels.ms', token: `tok-${++minted}`, expiresAt: new Date('2026-12-14T03:00:00Z') }),
        });
        disposeDevices = created.dispose;
        const handleRpc = createRpcHandler(router => router.service(ServerService, created.methods));
        server = http.createServer((req, res) => { if (!handleRpc(req, res)) { res.writeHead(404); res.end(); } });
        await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
        baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    });

    afterEach(async () => {
        disposeDevices();
        windowMs = undefined;
        server.closeAllConnections();
        await new Promise<void>(resolve => server.close(() => resolve()));
        fs.rmSync(tmp, { recursive: true, force: true });
    });

    const devices = () => createCocClient(ServerService, createCocTransport({ baseUrl }));
    const keyLines = () => fs.readFileSync(authorizedKeys, 'utf8').trim().split('\n').filter(Boolean);

    it('pairs over SSH: a restricted one-time key, swapped for the phone key on register', async () => {
        const start = await devices().createPairing({ mode: PairingMode.SSH, sshHost: 'box.example.com', sshUser: 'dev' });
        const payload = decodePairingQr(start.qrText);
        expect(payload).toMatchObject({ version: 1, serverName: 'box', serverIdentity: 'id-1' });
        expect(payload.connection.case).toBe('ssh');
        const ssh = payload.connection.value as { host: string; port: number; user: string; hostKeyFingerprints: string[]; bootstrapKey: string; remotePort: number };
        expect(ssh).toMatchObject({ host: 'box.example.com', port: 22, user: 'dev', remotePort: 4000 });
        expect(ssh.hostKeyFingerprints).toHaveLength(1);
        expect(ssh.hostKeyFingerprints[0]).toMatch(/^SHA256:[A-Za-z0-9+/]{43}$/);
        expect(Buffer.from(ssh.bootstrapKey, 'base64')).toHaveLength(32);
        expect(keyLines()).toEqual([expect.stringMatching(/^restrict,port-forwarding,permitopen="127\.0\.0\.1:4000" ssh-ed25519 \S+ coc-pairing-pair-/)]);

        const key = phoneKey();
        const { device, deviceSecret } = await devices().createDevice({ pairingSecret: payload.pairingSecret, name: 'iPhone', publicKey: key });
        expect(device).toMatchObject({ name: 'iPhone', mode: PairingMode.SSH });
        expect(deviceSecret).not.toBe('');
        expect(keyLines()).toEqual([`restrict,port-forwarding,permitopen="127.0.0.1:4000" ${key.split(' ').slice(0, 2).join(' ')} coc-device-${device!.id}`]);
        await expect(devices().createDevice({ pairingSecret: payload.pairingSecret, name: 'again', publicKey: key }))
            .rejects.toMatchObject({ code: Code.PermissionDenied });

        await devices().deleteDevice({ id: device!.id });
        expect(keyLines()).toEqual([]);
        expect((await devices().listDevices({})).devices).toEqual([]);
    });

    it('rejects a bad phone key and an expired window, removing the one-time key', async () => {
        const payload = decodePairingQr((await devices().createPairing({ mode: PairingMode.SSH, sshHost: 'box' })).qrText);
        await expect(devices().createDevice({ pairingSecret: payload.pairingSecret, publicKey: 'ssh-rsa AAAA' })).rejects.toMatchObject({ code: Code.InvalidArgument });
        await expect(devices().createPairing({ mode: PairingMode.SSH })).rejects.toMatchObject({ code: Code.InvalidArgument });
        await devices().deletePairing({ pairingId: 'pair-unknown' });
        expect(keyLines()).toHaveLength(1);
    });

    it('refuses a window once it has run out', async () => {
        disposeDevices();
        const short = createDeviceMethods({
            profile, dataDir: path.join(tmp, 'data'), getPort: () => 4000, getServer: () => ({ name: 'box', identity: 'id-1' }),
            authorizedKeysPath: authorizedKeys, hostKeyDir: path.join(tmp, 'etc-ssh'), pairingWindowMs: 50,
        });
        try {
            const payload = decodePairingQr((await short.methods.createPairing({ mode: PairingMode.SSH, sshHost: 'box', sshPort: 0, sshUser: '' } as never, desktop)).qrText);
            await new Promise(resolve => setTimeout(resolve, 80));
            await expect(short.methods.createDevice({ pairingSecret: payload.pairingSecret, name: '', publicKey: phoneKey() } as never, desktop))
                .rejects.toMatchObject({ code: Code.PermissionDenied });
            expect(keyLines()).toEqual([]);
        } finally {
            short.dispose();
        }
    });

    it('pairs over a Dev Tunnel and renews tokens only for the device secret', async () => {
        const payload = decodePairingQr((await devices().createPairing({ mode: PairingMode.DEV_TUNNEL })).qrText);
        expect(payload.connection).toMatchObject({ case: 'tunnel', value: { url: 'https://abc-4000.usw2.devtunnels.ms', token: 'tok-1' } });
        const registered = await devices().createDevice({ pairingSecret: payload.pairingSecret, name: 'iPad' });
        expect(registered.tunnelToken).toBe('tok-2');
        const before = (await devices().listDevices({})).devices[0].lastSeenAt!;
        await new Promise(resolve => setTimeout(resolve, 5));
        const renewed = await devices().renewTunnelAccess({ deviceId: registered.device!.id, deviceSecret: registered.deviceSecret });
        expect(renewed.token).toBe('tok-3');
        await expect(devices().renewTunnelAccess({ deviceId: registered.device!.id, deviceSecret: 'nope' })).rejects.toMatchObject({ code: Code.PermissionDenied });
        const [listed] = (await devices().listDevices({})).devices;
        expect(Number(listed.lastSeenAt!.seconds) * 1e3 + listed.lastSeenAt!.nanos / 1e6)
            .toBeGreaterThan(Number(before.seconds) * 1e3 + before.nanos / 1e6);
        expect(fs.existsSync(authorizedKeys)).toBe(false);
    });

    it('cancels a window early', async () => {
        const start = await devices().createPairing({ mode: PairingMode.SSH, sshHost: 'box' });
        await devices().deletePairing({ pairingId: start.pairingId });
        expect(keyLines()).toEqual([]);
    });
});

describe('device service profile wiring', () => {
    it('selects JSON configuration from the startup environment and rejects invalid selection before pairing', () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'device-profile-file-'));
        const previous = process.env.SHORTCUTS_PROFILE;
        const create = vi.fn(() => ({ closeAll: vi.fn() }) as unknown as Pairings);
        try {
            const file = path.join(dir, 'profile.json');
            fs.writeFileSync(file, JSON.stringify({ ...COC_DEVTUNNEL_PROFILE, id: 'configured', pairing: { capability: 'configured' } }));
            process.env.SHORTCUTS_PROFILE = file;
            const service = createDeviceMethods({
                dataDir: dir, getPort: () => 4000, getServer: () => ({ name: 'box', identity: 'id' }),
                pairingAdapters: { configured: { create, mintAccess: vi.fn() } },
            });
            service.dispose();
            expect(create).toHaveBeenCalledTimes(1);
            fs.writeFileSync(file, '{invalid');
            expect(() => createDeviceMethods({ dataDir: dir, getPort: () => 4000, getServer: () => ({ name: 'box', identity: 'id' }) })).toThrow('Unable to load');
            expect(create).toHaveBeenCalledTimes(1);
        } finally {
            if (previous === undefined) { delete process.env.SHORTCUTS_PROFILE; } else { process.env.SHORTCUTS_PROFILE = previous; }
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });

    it('uses the custom backend and mint adapter with overrides and the current server port', async () => {
        const dataDir = path.join(os.tmpdir(), 'device-profile-data');
        const authorizedKeysPath = path.join(dataDir, 'keys');
        const hostKeyDir = path.join(dataDir, 'host-keys');
        const expiresAt = new Date(Date.now() + 60_000);
        const device = { id: 'custom-device', name: 'phone', mode: 'tunnel' as const, pairedAt: expiresAt.toISOString(), lastSeenAt: expiresAt.toISOString() };
        const backend = {
            open: vi.fn(() => ({ id: 'custom-window', secret: 'pair-secret', expiresAtMs: expiresAt.getTime() })),
            peek: vi.fn(() => 'tunnel'),
            claim: vi.fn(() => ({ device, deviceSecret: 'device-secret' })),
            authenticate: vi.fn(() => device),
            list: vi.fn(() => [device]),
            remove: vi.fn(), close: vi.fn(), closeAll: vi.fn(), sweep: vi.fn(), hasOpenWindows: vi.fn(() => false),
        };
        const create = vi.fn(() => backend as unknown as Pairings);
        const phonePort = { ensure: vi.fn(async () => 6000) };
        const observed: Array<{ dataDir: string; port: number; phonePort: number | undefined }> = [];
        const mintAccess = vi.fn<DevTunnelPairingAdapter['mintAccess']>(async ctx => {
            observed.push({ dataDir: ctx.dataDir, port: ctx.getPort(), phonePort: await ctx.phonePort?.ensure() });
            return { url: 'https://custom.example.com', token: `custom-${observed.length}`, expiresAt };
        });
        const profile: DevTunnelProfile = { ...COC_DEVTUNNEL_PROFILE, id: 'custom', pairing: { capability: 'custom' } };
        let port = 4100;
        const scheduler = { register: vi.fn() };
        const service = createDeviceMethods({
            profile, pairingAdapters: { custom: { create, mintAccess } }, dataDir, getPort: () => port, getServer: () => ({ name: 'custom-box', identity: 'server-id' }),
            authorizedKeysPath, hostKeyDir, pairingWindowMs: 42_000, tunnelPhonePort: phonePort, scheduler,
        });
        try {
            expect(create).toHaveBeenCalledExactlyOnceWith({ dataDir, authorizedKeysPath, hostKeyDir, windowMs: 42_000 });
            port = 4200;
            const started = await service.methods.createPairing({ mode: PairingMode.DEV_TUNNEL } as never, desktop);
            expect(decodePairingQr(started.qrText)).toMatchObject({
                serverName: 'custom-box', serverIdentity: 'server-id', pairingSecret: 'pair-secret',
                connection: { case: 'tunnel', value: { url: 'https://custom.example.com', token: 'custom-1' } },
            });
            expect(backend.open).toHaveBeenCalledWith('tunnel', 4200);
            port = 4300;
            const registered = await service.methods.createDevice({ pairingSecret: 'pair-secret', name: 'phone' } as never, desktop);
            expect(registered).toMatchObject({ device: { id: 'custom-device' }, deviceSecret: 'device-secret', tunnelToken: 'custom-2' });
            expect(backend.claim).toHaveBeenCalledWith('pair-secret', 'phone', undefined, 4300);
            port = 4400;
            expect(await service.methods.renewTunnelAccess({ deviceId: device.id, deviceSecret: 'device-secret' } as never, desktop))
                .toMatchObject({ token: 'custom-3', url: 'https://custom.example.com' });
            expect(backend.authenticate).toHaveBeenCalledWith(device.id, 'device-secret', 'tunnel');
            expect(observed).toEqual([4200, 4300, 4400].map(port => ({ dataDir, port, phonePort: 6000 })));
            expect(mintAccess.mock.calls[0][0].phonePort).toBe(phonePort);
            expect(mintAccess.mock.calls[0][0].env).toBe(process.env);
            expect((await service.methods.listDevices({} as never, desktop)).devices).toMatchObject([{ id: device.id }]);
            await service.methods.deleteDevice({ id: device.id } as never, desktop);
            expect(backend.remove).toHaveBeenCalledWith(device.id);
            await service.methods.deletePairing({ pairingId: 'custom-window' } as never, desktop);
            expect(backend.close).toHaveBeenCalledWith('custom-window');
            expect(create).toHaveBeenCalledTimes(1);
            expect(scheduler.register).toHaveBeenCalledWith(expect.objectContaining({ id: 'devices:pairing-sweep', when: { every: 60_000 } }));
        } finally {
            service.dispose();
        }
        expect(backend.closeAll).toHaveBeenCalledTimes(1);
    });

    it('keeps cliTunnelAccess native errors mapped to Connect errors for a custom profile', async () => {
        const failure = new PairingError('Unavailable', 'custom mint unavailable');
        const mintAccess = vi.fn<DevTunnelPairingAdapter['mintAccess']>(async () => { throw failure; });
        const profile: DevTunnelProfile = { ...COC_DEVTUNNEL_PROFILE, pairing: { capability: 'custom' } };
        const mint = cliTunnelAccess(path.join(os.tmpdir(), 'device-profile-data'), () => 4500, undefined, profile, { custom: { create: vi.fn(), mintAccess } });
        await expect(mint()).rejects.toMatchObject({ code: Code.Unavailable, rawMessage: failure.message });
        expect(mintAccess).toHaveBeenCalledTimes(1);
    });

    it('keeps the explicit mint override ahead of the profile adapter', async () => {
        const create = vi.fn(() => ({ closeAll: vi.fn() }) as unknown as Pairings);
        const mintAccess = vi.fn();
        const mintTunnelAccess = vi.fn(async () => { throw new PairingError('FailedPrecondition', 'override failure'); });
        const service = createDeviceMethods({
            profile: { ...COC_DEVTUNNEL_PROFILE, pairing: { capability: 'custom' } },
            pairingAdapters: { custom: { create, mintAccess } },
            dataDir: path.join(os.tmpdir(), 'device-profile-data'), getPort: () => 4000,
            getServer: () => ({ name: 'box', identity: 'id' }), mintTunnelAccess,
        });
        try {
            await expect(service.methods.createPairing({ mode: PairingMode.DEV_TUNNEL } as never, desktop))
                .rejects.toMatchObject({ code: Code.FailedPrecondition, rawMessage: 'override failure' });
            expect(mintTunnelAccess).toHaveBeenCalledTimes(1);
            expect(mintAccess).not.toHaveBeenCalled();
        } finally {
            service.dispose();
        }
    });
});
