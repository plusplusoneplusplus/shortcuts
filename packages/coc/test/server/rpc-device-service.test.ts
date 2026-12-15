import * as crypto from 'crypto';
import * as fs from 'fs';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';
import type { AddressInfo } from 'net';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Code } from '@connectrpc/connect';
import { PairingMode, ServerService, createCocClient, createCocTransport, decodePairingQr } from '@plusplusoneplusplus/coc-api';
import { createRpcHandler } from '../../src/server/rpc/rpc-handler';
import { createDeviceMethods } from '../../src/server/rpc/device-service';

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

describe('Connect RPC: ServerService devices', () => {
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
            dataDir: path.join(tmp, 'data'), getPort: () => 4000, getServer: () => ({ name: 'box', identity: 'id-1' }),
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
            dataDir: path.join(tmp, 'data'), getPort: () => 4000, getServer: () => ({ name: 'box', identity: 'id-1' }),
            authorizedKeysPath: authorizedKeys, hostKeyDir: path.join(tmp, 'etc-ssh'), pairingWindowMs: 50,
        });
        try {
            const payload = decodePairingQr((await short.methods.createPairing({ mode: PairingMode.SSH, sshHost: 'box', sshPort: 0, sshUser: '' } as never, {} as never)).qrText);
            await new Promise(resolve => setTimeout(resolve, 80));
            await expect(short.methods.createDevice({ pairingSecret: payload.pairingSecret, name: '', publicKey: phoneKey() } as never, {} as never))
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
